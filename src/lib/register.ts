import { INVOICE_SECONDS } from "../interfaces/payments.js";
import { dbDelete, dbMultiSelect, dbUpdate, dbUpsert } from "./database/core.js";
import { generatePassword } from "./authorization.js";
import { hashString } from "./hash.js";
import { hextoNpub, normalizePubkey } from "./nostr/NIP19.js";
import { validateInviteCode } from "./invitations.js";
import { getNewDate } from "./utils.js";
import { logger } from "./logger.js";
import { getConfig, isModuleEnabled, toConfigList } from "./config/core.js";
import { calculateSatoshi, leaveTransaction, releaseTransaction } from "./payments/core.js";
import { PENDING_PAYMENT } from "./payments/ledger.js";
import { acquireLock } from "./storage/locks.js";

/**
 * 
 * @param username - The username to be checked.
 * @param domain - The domain to be checked.
 * @param hex - The key asking, its own registration doesn't count.
 * @returns {Promise<boolean>} A promise that resolves to true if the username is available, or false if it is not.
 */
const isUsernameAvailable = async (username: string, domain: string, hex: string = ""): Promise<boolean> => {

    if (username == "" || username == undefined) {return false}
    if (domain == "" || domain == undefined) {return false}

    // Waiting for the one-time code doesn't hold a name, unless it is already paid.
    const result = await dbMultiSelect(["hex"], "registered",
        "username = ? and domain = ? and hex <> ? and (pendingotc = 0 or exists (select 1 from transactions where transactions.id = registered.transactionid and transactions.paid = 1))",
        [username, domain, hex], true);
    if (result.length > 0) {return false}
    return true;
}

/**
 * 
 * @param pubkey - The pubkey to be checked. (hex or npub)
 * @param domain - The domain to be checked.
 * @returns {Promise<boolean>} A promise that resolves to true if the pubkey is on the domain, or false if it is not.
 */
const isPubkeyOnDomainAvailable = async (pubkey: string, domain: string): Promise<boolean> => {
    
    if (pubkey == "" || pubkey == undefined) {return false}
    if (domain == "" || domain == undefined) {return false}

    const result = await dbMultiSelect(["hex"],"registered","(pubkey = ? or hex = ?) and domain = ? and pendingotc = ?",[pubkey, pubkey, domain, "0"], true);
    if (result.length > 0) {return false}
    return true;
}

// The domain itself (NIP-05), the account of the server, and the ones of Settings > Addresses.
const isReservedName = (username: string, domain: string): boolean =>
    ["_", "public", ...toConfigList(getConfig(domain, ["register", "addresses", "reserved"]))].some(name => name.toLowerCase() == username.toLowerCase());

// One at a time per address: two keys asking at once both found it free.
// And per key, taken before the address: its registration could change between reading and confirming it.
const lockAddress = (username: string, domain: string): Promise<() => void> => acquireLock(`address:${username}@${domain}`.toLowerCase());
const lockKey = (hex: string, domain: string): Promise<() => void> => acquireLock(`registering:${hex}@${domain}`.toLowerCase());

/**
 * 
 * @param username - The username to be added.
 * @param pubkey - The pubkey of the user. (hex or npub)
 * @param password - The password of the user.
 * @param domain - The domain of the user.
 * @param comments - Comments to be added to the user.
 * @returns {Promise<number>} A promise that resolves to the id of the user, or 0 if an error occurs.
 */

const addNewUsername = async (username: string, pubkey: string, password:string, domain: string, comments:string = "", active = false, inviteCode = "", checkInvite : boolean = true, sendDM : boolean = false, allowed : boolean = false): Promise<number> => {

    if (username == "" || username == undefined) {return 0}
    if (pubkey == "" || pubkey == undefined) {return 0}
    if (domain == "" || domain == undefined) {return 0}
    pubkey = await normalizePubkey(pubkey);
    if (pubkey == "") {return 0}

    // Without a password the column stays empty, and nobody signs in with one until they set it.
    const hashedPassword = password ? await hashString(password, 'password') : "";

    const unlockKey = await lockKey(pubkey, domain);
    const unlock = await lockAddress(username, domain);
    try {
    if (await isUsernameAvailable(username, domain, pubkey) == false) {return 0}
    if (await isPubkeyOnDomainAvailable(pubkey, domain) == false) {return 0}

    if (getConfig(domain, ["register", "requireinvite"]) == true && checkInvite && inviteCode == "") {return 0}

    // Another try of a registration that didn't get to the one-time code writes over it.
    const previous = await getPendingRegistration(pubkey, domain);

    if (getConfig(domain, ["register", "requireinvite"]) == true && checkInvite && await validateInviteCode(inviteCode, previous?.id, domain) == false) {return 0}

    const createUsername = await dbUpsert("registered", {
        pubkey: await hextoNpub(pubkey),
        hex: pubkey,
        username: username,
        password: hashedPassword,
        domain: domain,
        active: active ? 1 : 0,
        pendingotc: active ? 0 : 1,
        allowed: allowed ? 1 : 0,
        date: getNewDate(),
        comments: comments
    }, ["pubkey", "hex", "domain"]);
                                    
    if (createUsername == 0) {return 0}

    if (getConfig(domain, ["register", "requireinvite"]) == true && checkInvite ) {
        // The code goes to one registration only, whoever writes it first.
        const claimed = await dbUpdate("invitations", {"inviteeid": createUsername, "inviteedate": getNewDate()}, ["code", "inviteeid", "active"], [inviteCode, "IS NULL", 1]);
        if (!claimed && !await validateInviteCode(inviteCode, createUsername, domain)) {
            await deleteRegistration(createUsername);
            return 0;
        }
    }

    // An unpaid invoice made for another name doesn't pay for this one, prices go by length.
    if (previous && previous.transactionid && previous.username.toLowerCase() != username.toLowerCase() && !previous.paid) {
        await dbUpdate("registered", {"transactionid": null}, ["id"], [createUsername]);
    }
    
    if (!password && sendDM) {
        // The account of the first run: its password goes to the owner by message.
        const newPassword = await generatePassword(domain, pubkey, true, true, false, false, createUsername);
        // Nobody took the message. The account is there, and another password can be asked for later.
        if (!newPassword) logger.warn(`addNewUsername - The password of ${username} could not be sent`);
    }

    if (createUsername == 0) {return 0}

    return createUsername;
    } finally { unlock(); unlockKey(); }
}

/**
 * 
 * @param pubkey - The pubkey to be checked. (hex or npub)
 * @returns {Promise<JSON[]>} A promise that resolves to an array of JSON objects containing the usernames and domains associated with the pubkey.
 */
const getUsernames = async (pubkey: string): Promise<JSON[]> => {

    if (pubkey == "" || pubkey == undefined) {return []}

    const result = await dbMultiSelect(["username", "domain"],"registered","hex = ?",[pubkey], false);
    if (result.length == 0) {return []}
    return result;
}

interface PendingRegistration { id: number; username: string; active: boolean; transactionid: number; paid: boolean; satoshi: number }

const pendingFields = ["id", "username", "active", "transactionid",
    "(SELECT transactions.paid FROM transactions WHERE transactions.id = registered.transactionid LIMIT 1) AS paid",
    "(SELECT transactions.satoshi FROM transactions WHERE transactions.id = registered.transactionid LIMIT 1) AS satoshi"];

const toPendingRegistration = (row: any): PendingRegistration | null => row ? {
    id: Number(row.id), username: String(row.username), active: Number(row.active) == 1,
    transactionid: Number(row.transactionid) || 0, paid: Number(row.paid) == 1, satoshi: Number(row.satoshi) || 0,
} : null;

/**
 * The registration of a key that still waits for its one-time code, if there is one.
 */
const getPendingRegistration = async (hex: string, domain: string): Promise<PendingRegistration | null> =>
    toPendingRegistration((await dbMultiSelect(pendingFields, "registered", "hex = ? and domain = ? and pendingotc = 1", [hex, domain], true))[0]);

/**
 * The registration of a key that only waits for its payment, so whoever left the
 * page can come back to the invoice. Without a name, whichever it is.
 */
const getUnpaidRegistration = async (hex: string, domain: string, username: string = ""): Promise<PendingRegistration | null> =>
    toPendingRegistration((await dbMultiSelect(pendingFields, "registered", "hex = ? and domain = ? and (? = '' or username = ?) and pendingotc = 0 and active = 0 and comments = ?", [hex, domain, username, username, PENDING_PAYMENT], true))[0]);

/**
 * If that key already has that name, active or waiting only for its payment:
 * asking again (a new invoice, an answer that got lost) isn't another registration.
 */
const isAlreadyTheirs = async (hex: string, domain: string, username: string, onlyActive: boolean = false): Promise<boolean> =>
    (await dbMultiSelect(["id"], "registered", `hex = ? and domain = ? and username = ? and pendingotc = 0 and (active = 1${onlyActive ? "" : " or comments = ?"})`, [hex, domain, username, ...(onlyActive ? [] : [PENDING_PAYMENT])], true)).length > 0;

/**
 * The key proved it is theirs with the one-time code: the registration becomes
 * active, or stays waiting for its payment.
 *
 * @returns active, payment (still to be paid), taken (another key got the name
 * meanwhile), changed (somebody asked for another name with this key meanwhile,
 * anyone can before the code) or none (nothing was waiting for a code).
 */
const confirmRegistration = async (hex: string, domain: string, username: string = ""): Promise<"active" | "payment" | "taken" | "changed" | "none"> => {

    const unlockKey = await lockKey(hex, domain);
    let unlock = (): void => undefined;
    try {
    const registration = await getPendingRegistration(hex, domain);
    if (!registration) return "none";
    if (username && username.toLowerCase() != registration.username.toLowerCase()) return "changed";
    unlock = await lockAddress(registration.username, domain);
    if (!await isUsernameAvailable(registration.username, domain, hex)) return "taken";

    // Without an invoice yet (the wallet can take a while) the price says whether there will be one.
    const size = registration.username.length;
    const owes = registration.transactionid > 0 || calculateSatoshi(domain, "reversed", size, getConfig(domain, ["register", "minUsernameLength"]), getConfig(domain, ["register", "maxUsernameLength"]), Number(getConfig(domain, ["payments", "satoshi", "registerMaxSatoshi"])) || 0) > 0;
    const unpaid = !registration.active && !registration.paid && owes && isModuleEnabled("payments", domain);
    const updated = await dbUpdate("registered", {"pendingotc": 0, "active": unpaid ? 0 : 1, "comments": unpaid ? PENDING_PAYMENT : ""}, ["id", "pendingotc"], [registration.id, 1]);
    if (!updated) return "none";
    if (!unpaid) return "active";

    // The payment may have arrived between the read and the write, too early to activate it.
    const [transaction] = await dbMultiSelect(["paid"], "transactions", "id = (SELECT transactionid FROM registered WHERE id = ?)", [registration.id], true);
    if (Number(transaction?.paid) != 1) return "payment";
    await activateRegistration(registration.id);
    return "active";
    } finally { unlock(); unlockKey(); }
};

/**
 * Activates a registration that waited for its payment. One that is not waiting
 * (an admin switched it off) is left alone.
 */
const activateRegistration = async (id: number): Promise<boolean> =>
    await dbUpdate("registered", {"active": 1, "comments": ""}, ["id", "active", "pendingotc", "comments"], [id, 0, 0, PENDING_PAYMENT]);

/**
 * Lets go of a name that waits for its payment, so its key can ask for another one.
 * The registration stays, without a name of its own until that one is written over it.
 * @returns False when it was paid meanwhile: the name is theirs.
 */
const leaveUnpaidName = async (registration: PendingRegistration): Promise<boolean> =>
    await leaveTransaction(registration.transactionid) &&
    await dbUpdate("registered", {"pendingotc": 1, "transactionid": null, "comments": "Pending OTC verification"}, ["id", "active", "comments"], [registration.id, 0, PENDING_PAYMENT]);

/**
 * Deletes a registration that was never completed and gives its invitation back.
 */
const deleteRegistration = async (id: number): Promise<boolean> => {

    const deleted = await dbDelete("registered", ["id", "active"], [id, 0]);
    if (!deleted) {
        logger.error(`deleteRegistration - Error trying to delete not active user with id: ${id}`);
        return false;
    }

    for (const invite of await dbMultiSelect(["id"], "invitations", "inviteeid = ?", [id], false)) {
        const clearInvite = await dbUpdate("invitations", {"inviteeid": null, "inviteedate": null}, ["id"], [invite.id]);
        if (!clearInvite) logger.error(`deleteRegistration - Error trying to clear invite for user with id: ${id}`);
    }
    return true;
};

// A code lasts 15 minutes and can be asked for again; an invoice nobody pays holds a name while it lasts.
const PENDING_OTC_MS = 60 * 60 * 1000;
const PENDING_PAYMENT_MS = INVOICE_SECONDS * 1000;

/**
 * Removes the registrations nobody finished: without their one-time code after an
 * hour, or without their payment once the invoice ends. One whose invoice was paid, or
 * can still be paid, stays.
 */
let cleaning = false;
const cleanPendingUsers = async (): Promise<void> => {

    if (cleaning) return;
    cleaning = true;
    try {
        // Activated by an admin without the code.
        for (const user of await dbMultiSelect(["id"], "registered", "pendingotc = 1 and active = 1", [], false)) {
            const updated = await dbUpdate("registered", {"pendingotc": "0"}, ["id"], [user.id]);
            if (!updated) logger.error(`cleanPendingUsers - Error trying to update active user with id: ${user.id}`);
        }

        const users = await dbMultiSelect(["id", "transactionid"], "registered",
            "active = 0 and balance <= 0 and ((pendingotc = 1 and date < ?) or (pendingotc = 0 and comments = ? and date < ?))",
            [new Date(Date.now() - PENDING_OTC_MS), PENDING_PAYMENT, new Date(Date.now() - PENDING_PAYMENT_MS)], false);
        let cleaned = 0;
        for (const user of users) {
            if (await releaseTransaction(Number(user.transactionid) || 0) != "gone") continue;
            if (await deleteRegistration(Number(user.id))) cleaned++;
        }
        if (cleaned > 0) logger.info(`cleanPendingUsers - Cleaned ${cleaned} registrations never finished`);
    } catch (error) {
        logger.error(`cleanPendingUsers - Error: ${error}`);
    } finally {
        cleaning = false;
    }
};

/*
* Periodically clean the registrations nobody finished
*/
setInterval(cleanPendingUsers, 10 * 60 * 1000) // 10 minutes

export { isReservedName, isUsernameAvailable, addNewUsername, isPubkeyOnDomainAvailable, getUsernames, getPendingRegistration, getUnpaidRegistration, leaveUnpaidName, confirmRegistration, isAlreadyTheirs, activateRegistration, deleteRegistration, cleanPendingUsers };