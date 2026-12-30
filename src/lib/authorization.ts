import { Request } from "express";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import { Event } from "nostr-tools";

import { dbMultiSelect, dbSelect, dbUpdate } from "./database/core.js";
import { logger } from "./logger.js";
import { authHeaderResult } from "../interfaces/authorization.js";
import { hashString, validateHash } from "./hash.js";
import { deliverMessage, sendMessage } from "./nostr/NIP04.js";
import type { Delivery } from "./nostr/core.js";
import { isNIP98Valid } from "./nostr/NIP98.js";
import { isBUD11AuthValid } from "./blossom/BUD11.js";
import { NIPKinds, HEX64 } from "../interfaces/nostr.js";
import { BUDKinds } from "../interfaces/blossom.js";
import { isEntityBanned } from "./security/banned.js";
import { getClientInfo } from "./security/ips.js";
import { npubToHex } from "./nostr/NIP19.js";
import { getConfig } from "./config/core.js";
import { initRedis } from "./redis/client.js";
import { PENDING_ROW } from "./accounts.js";

const redisCore = await initRedis(0, false);

/**
 * The base64 token of an `Authorization: Nostr <token>` header. The scheme name is
 * case-insensitive (RFC 9110).
 *
 * @param header - The Authorization header.
 * @returns The token, or "" when the scheme is another one or there is no token.
 */
const getNostrToken = (header: string | undefined): string => {
	return /^nostr +(\S+)\s*$/i.exec(header || "")?.[1] || "";
};

// Rejection reasons travel in the X-Reason header and may quote the client's own tags:
// anything outside printable ASCII would make setHeader throw.
const toSafeReason = (result: authHeaderResult): authHeaderResult => {
	return { ...result, message: result.message.replace(/[^\x20-\x7e]/g, "?").substring(0, 300) };
};

/**
 * Parses the authorization header and checks if it is valid. (Authkey, NIP98 or BUD11)
 * Always check if the header's pubkey is banned.
 * 
 * @param req - The request object.
 * @param endpoint - The endpoint of the request.
 * @param checkAdminPrivileges - A boolean indicating whether to check if the header's pubkey has admin privileges.
 * @param checkRegistered - A boolean indicating whether to check if the header's pubkey is registered.
 * @param checkActive - A boolean indicating whether to check if the header's pubkey is active.
 * @param allowGuests - With checkRegistered: a signed-in key without an address here is fine too. For what a key does with its own things.
 * @returns A promise that resolves to a VerifyResultMessage object.
 */
const parseAuthHeader = async (req: Request, endpoint: string = "", checkAdminPrivileges : boolean, checkRegistered : boolean, checkActive : boolean, allowGuests : boolean = false): Promise<authHeaderResult> => {

	// Authkey. Cookie bearer token
	if (req.cookies && req.cookies.authkey && checkRegistered) {
		logger.debug(`parseAuthHeader - authkey cookie present`, "|", getClientInfo(req).ip);
        return await isAuthkeyValid(req.cookies.authkey, checkAdminPrivileges, true, allowGuests);
    }
	if (allowGuests) checkRegistered = false;

	//Check if request has authorization header.
	if (req.headers.authorization === undefined) {
		if(endpoint != 'getMediaByURL' && endpoint != 'list' && endpoint != 'getMediaStatusbyID' && endpoint != 'registerUsername'){
			logger.debug(`parseAuthHeader - Authorization header not found, endpoint: ${endpoint}, URL: ${req.url}`, "|", getClientInfo(req).ip);
		} 
		return {status: "error", message: "Authorization header not found", pubkey:"", authkey:"", kind: 0};
	}

	// NIP98 or BUD11. Nostr / Blossom token
	if (/^nostr( |$)/i.test(req.headers.authorization)) {
		let authevent: Event;
		logger.debug(`parseAuthHeader - NIP98 / BUD11 auth present on request`, "|", getClientInfo(req).ip);
		try {
			authevent = JSON.parse(Buffer.from(getNostrToken(req.headers.authorization), "base64").toString("utf8"));
			if (authevent === null || typeof authevent != "object") throw new Error("the token is not a JSON event");
		} catch (error) {
			logger.debug(`parseAuthHeader - 400 Bad request - ${error}`, "|", getClientInfo(req).ip);
			return {status: "error", message: "Malformed authorization header", pubkey:"", authkey : "", kind: 0};
		}

		// Check NIP98 / BUD11
		try {
			if (authevent.kind == BUDKinds.BUD11_auth) {
				return toSafeReason(await isBUD11AuthValid(authevent, req, endpoint, checkAdminPrivileges, checkRegistered, checkActive));
			}

			if (authevent.kind == NIPKinds.NIP98){
				return toSafeReason(await isNIP98Valid(authevent, req, checkAdminPrivileges, checkRegistered, checkActive));
			}
		} catch (error) {
			logger.error(`parseAuthHeader - Internal server error: ${error}`, "|", getClientInfo(req).ip);
			return {status: "error", message: "The authorization could not be checked, try again", pubkey:"", authkey : "", kind: 0};
		}

		logger.debug(`parseAuthHeader - Unsupported auth event kind`, "|", getClientInfo(req).ip);
		return toSafeReason({status: "error", message: `Unsupported auth event kind: ${authevent.kind} (expected ${BUDKinds.BUD11_auth} or ${NIPKinds.NIP98})`, pubkey:"", authkey:"", kind: 0});
	}
	
	// If none of the above, return error
	logger.debug(`parseAuthHeader - Unsupported Authorization scheme`, "|", getClientInfo(req).ip);
	return {status: "error", message: "Unsupported Authorization scheme (expected Nostr)", pubkey:"", authkey:"", kind: 0};

};

/**
 * Validates a public key by checking if it exists in the registered table of the database. If it is active and not banned.
 * Optionally checks if the public key has admin privileges.
 * @param {string} pubkey - The public key to validate.
 * @param {boolean} [checkAdminPrivileges=false] - A boolean indicating whether to check if the public key has admin privileges. Optional.
 * @returns {Promise<boolean>} A promise that resolves to a boolean indicating whether the public key is valid and, if checkAdminPrivileges is true, whether it has admin privileges. Returns false if an error occurs, if the public key is not provided, or if it does not exist in the registered table.
 */
const isPubkeyValid = async (pubkey: string, checkAdminPrivileges = false, checkRegistered = true, checkActive = true): Promise<boolean> => {

	if (pubkey === undefined || pubkey === "") {
		logger.debug(`isPubkeyValid - No pubkey provided`);
		return false;
	}

	// Ban first: an unregistered pubkey used to come back valid from the branch
	// below without ever being checked, so a banned guest could keep uploading.
	if (await isPubkeyBanned(pubkey) == true) {
		logger.debug(`isPubkeyValid - Pubkey is banned: ${pubkey}`);
		return false;
	}
	if (await isPubkeyRegistered(pubkey) == false) {
		logger.debug(`isPubkeyValid - Pubkey not registered: ${pubkey}`);
		return checkRegistered? false : true
	}
	// A registration nobody finished is no account yet. Anyone can start one for any
	// key, and it must not leave that key worse than a guest.
	if (checkActive && await isRegistrationPending(pubkey)) {
		logger.debug(`isPubkeyValid - Pubkey registration is not finished: ${pubkey}`);
		return checkRegistered? false : true
	}
	if (checkActive && await isPubkeyActive(pubkey) == false) {
		logger.debug(`isPubkeyValid - Pubkey is not active: ${pubkey}`);
		return false;
	}
	if (checkAdminPrivileges && await isPubkeyAllowed(pubkey) == false) {
		logger.debug(`isPubkeyValid - Pubkey is not allowed: ${pubkey}`);
		return false;}

	return true;
}


/**
 * Validates a public key by checking if it exists in the registered table of the database.
 * @param {string} pubkey - The public key to validate.
 * @returns {Promise<boolean>} A promise that resolves to a boolean indicating whether the public key is registered. Returns false if an error occurs.
 */
const isPubkeyRegistered = async (pubkey: string): Promise<boolean> => {
	if (!pubkey) {return false}
	const pubkeyData = await dbMultiSelect(["id"], "registered", "hex = ?", [pubkey], true);
	if (pubkeyData.length == 0) {return false;}
	return true;
}

// True when every row of the key is waiting.
const isRegistrationPending = async (pubkey: string): Promise<boolean> => {
	const pubkeyData = await dbMultiSelect(["COUNT(*) AS total", `SUM(${PENDING_ROW}) AS pending`], "registered", "hex = ?", [pubkey], true);
	return Number(pubkeyData[0]?.total) > 0 && Number(pubkeyData[0].total) == Number(pubkeyData[0].pending);
}

/**
 * Validates a public key by checking if it is active.
 * @param {string} pubkey - The public key to validate.
 * @returns {Promise<boolean>} A promise that resolves to a boolean indicating whether the public key is active. Returns false if an error occurs.
 */
const isPubkeyActive = async (pubkey: string): Promise<boolean> => {
	if (!pubkey) {return false}
	const pubkeyData = await dbMultiSelect(["active"], "registered", `hex = ? and not ${PENDING_ROW}`, [pubkey], true);
	if (pubkeyData.length == 0) {return false;}
	if (pubkeyData[0].active == 0) {return false;}
	return true;
}

/**
 * Validates a public key by checking if it is allowed. (Admin privileges)
 * @param {string} pubkey - The public key to validate.
 * @returns {Promise<boolean>} A promise that resolves to a boolean indicating whether the public key is allowed. Returns false if an error occurs.
 */
const isPubkeyAllowed = async (pubkey: string): Promise<boolean> => {
	if (!pubkey) {return false}
	const pubkeyData = await dbMultiSelect(["allowed"], "registered", "hex = ?", [pubkey], true);
	if (pubkeyData.length == 0) {return false;}
	if (pubkeyData[0].allowed == 0) {return false;}
	return true;
}

/**
 * Validates a public key by checking if it is banned.
 * @param {string} pubkey - The public key to validate.
 * @returns {Promise<boolean>} A promise that resolves to a boolean indicating whether the public key is banned. Returns true if an error occurs.
 */
const isPubkeyBanned = async (pubkey: string): Promise<boolean> => {
	if (!pubkey) {return false}
	// The ban cache keys every banned pubkey by hex under "registered", whether
	// the ban sits on a registered row or on an unregistered one in `pubkeys`.
	if (await isEntityBanned(pubkey, "registered")) {return true;}
	const pubkeyData = await dbMultiSelect(["id"], "registered", "hex = ?", [pubkey], true);
	if (pubkeyData.length == 0) {return false;}
	if (await isEntityBanned(pubkeyData[0].id, "registered")) {return true;}
	return false;
}

/**
 * Checks a username and password. The same username can exist on several domains, so the
 * password, the active flag and the pubkey always come from the same row, and rows waiting
 * for their OTC don't count.
 * @param {string} username - The username of the user.
 * @param {string} password - The password provided by the user to be validated.
 * @param {boolean} [checkAdminPrivileges=true] - A boolean indicating whether to check if the user has admin privileges. Optional, default is true.
 * @returns {Promise<string>} The hex pubkey the credentials belong to, or an empty string if they are not valid.
 */
const getPasswordUser = async (username: string, password: string, checkAdminPrivileges = true): Promise<string> => {

	if (typeof username != "string" || typeof password != "string" || username == "" || password == "") {return "";}

	const users = await dbMultiSelect(["hex", "password"], "registered", "username = ? AND active = 1 AND pendingotc = 0", [username], false);
	for (const user of users) {
		if (!user.password || !await validateHash(password, user.password)) {continue;}
		if (await isPubkeyValid(user.hex, checkAdminPrivileges)) {return user.hex;}
	}
	return "";

};

/** The key of an address that is switched off, when the password is the right one. "" otherwise. */
const getOffPasswordUser = async (username: string, password: string): Promise<string> => {
	if (typeof username != "string" || typeof password != "string" || username == "" || password == "") {return "";}
	const users = await dbMultiSelect(["hex", "password"], "registered", `username = ? AND active = 0 AND NOT ${PENDING_ROW}`, [username], false);
	for (const user of users) if (user.password && await validateHash(password, user.password) && !await isPubkeyBanned(user.hex)) {return user.hex;}
	return "";
};

/**
 * The passwords of a key: it has one per address, any of them will do.
 */
const getPasswordHashes = async (pubkey: string): Promise<string[]> => {
	if (!pubkey) return [];
	const rows = await dbMultiSelect(["password"], "registered", "hex = ? AND active = 1 AND pendingotc = 0", [pubkey], false);
	return rows.map(row => String(row.password || "")).filter(hash => hash != "");
};

const isPasswordOf = async (pubkey: string, password: unknown): Promise<boolean> => {
	if (typeof password != "string" || password == "") return false;
	for (const hash of await getPasswordHashes(pubkey)) if (await validateHash(password, hash)) return true;
	return false;
};

/**
 * Changes the password of a key on all its addresses, the unfinished ones too, so
 * that no old one is left working anywhere.
 * @param {string} pubkey - The hex public key.
 * @param {string} password - The new one, already looked at (lib/password.ts). "" removes it.
 * @returns {Promise<boolean>} Whether it was saved.
 */
const changePassword = async (pubkey: string, password: string): Promise<boolean> => {
	if (!pubkey || typeof password != "string") return false;
	const hash = password == "" ? "" : await hashString(password, "password");
	// An empty hash means no password: a failure must not end up removing it.
	if (password != "" && hash == "") return false;
	return endSessions(pubkey, { "password": hash });
};

// Sign-ins older than this don't count, per key. Looked up on every request, so kept a minute;
// what changes here is seen at once.
const SESSIONS_MS = 60 * 1000;
const SESSIONS_MAX = 5000;
const sessionsFrom = new Map<string, { from: number, at: number }>();

const getSessionsFrom = async (pubkey: string): Promise<number> => {
	const known = sessionsFrom.get(pubkey);
	if (known && Date.now() - known.at < SESSIONS_MS) return known.from;
	const rows = await dbMultiSelect(["MAX(sessionsfrom) AS sessionsfrom"], "registered", "hex = ?", [pubkey], true);
	const from = Number(rows[0]?.sessionsfrom) || 0;
	if (sessionsFrom.size >= SESSIONS_MAX) sessionsFrom.clear();
	sessionsFrom.set(pubkey, { from, at: Date.now() });
	return from;
};

/**
 * Signs a key out of everywhere. Whoever asks for it needs a new token to go on.
 * @param {string} pubkey - The hex public key, with an address here.
 * @param {object} fields - What else to write in the same go.
 * @returns {Promise<boolean>} Whether it was saved.
 */
const endSessions = async (pubkey: string, fields: Record<string, string> = {}): Promise<boolean> => {
	const from = Math.floor(Date.now() / 1000);
	if (!await dbUpdate("registered", { ...fields, "sessionsfrom": from }, ["hex"], [pubkey])) return false;
	sessionsFrom.set(pubkey, { from, at: Date.now() });
	return true;
};

interface AuthToken { identifier: string, allowed: boolean, iat: number, exp: number, keep?: boolean }

/** What a sign-in token says, or null when it is not ours, has expired or was signed out. */
const readAuthToken = async (token: string): Promise<AuthToken | null> => {
	try {
		const read = jwt.verify(token, getConfig(null, ["session", "secret"]), { algorithms: ["HS256"] }) as AuthToken;
		return read.iat < await getSessionsFrom(read.identifier) ? null : read;
	} catch { return null; }
};

/** Whether a token is near its end and gets a new one: 15 minutes, or half its time when it lasts for days. */
const isAuthTokenOld = (token: AuthToken): boolean => token.exp - Math.floor(Date.now() / 1000) < (token.keep ? KEEP_SECONDS / 2 : 900);

/** How long a token has left, in milliseconds. 0 when it can't be read. */
const authTokenLeft = (token: string): number => Math.max(0, (Number((jwt.decode(token) as AuthToken | null)?.exp) || 0) * 1000 - Date.now());

/**
 * Verifies the authorization of a request by checking the provided authorization key.
 * @param {string} authString - The authorization key to verify.
 * @param {boolean} [checkAdminPrivileges=true] - A boolean indicating whether to check if the authorization key has admin privileges. Optional, default is true.
 * @returns {Promise<checkAuthkeyResult>} The result of the authorization check, including the status, a message, and the new authkey if the check was successful.
 */
const isAuthkeyValid = async (authString: string, checkAdminPrivileges: boolean = true, checkActive: boolean = true, allowGuests: boolean = false): Promise<authHeaderResult> => {
    if (!authString) {
		logger.debug(`isAuthkeyValid - Unauthorized request, no authorization header`);
        return { status: "error", message: "Unauthorized", authkey: "", pubkey: "", kind: 0 };
    }

    try {
		const decoded = jwt.verify(authString, getConfig(null, ["session", "secret"]), { algorithms: ["HS256"] }) as AuthToken;
		if (decoded.iat < await getSessionsFrom(decoded.identifier)) {
			logger.debug(`isAuthkeyValid - Unauthorized request, signed out from everywhere. pubkey: ${decoded.identifier}`);
			return { status: "error", message: "Token expired", authkey: "", pubkey: "", kind: 0 };
		}
		if (checkActive && await isPubkeyActive(decoded.identifier) == false && !(allowGuests && !checkAdminPrivileges && await isPubkeyValid(decoded.identifier, false, false))) {
			logger.debug(`isAuthkeyValid - Unauthorized request, user is not active. pubkey: ${decoded.identifier}`);
			return { status: "error", message: "Unauthorized", authkey: "", pubkey: "", kind: 0 };
		}

		if (await isPubkeyBanned(decoded.identifier)) {
			logger.debug(`isAuthkeyValid - Unauthorized request, user is banned. pubkey: ${decoded.identifier}`);
			return { status: "error", message: "Unauthorized", authkey: "", pubkey: "", kind: 0 };
		}

		// Read now, not from the token: it may be older than the last change of privileges.
		const allowed = await isPubkeyAllowed(decoded.identifier);
        if (checkAdminPrivileges && !allowed) {
			logger.debug(`isAuthkeyValid - Unauthorized request, insufficient privileges. pubkey: ${decoded.identifier}`);
            return { status: "error", message: "Unauthorized", authkey: "", pubkey: "", kind: 0 };
        }

		if (isAuthTokenOld(decoded)) authString = generateAuthToken(decoded.identifier, allowed, decoded.keep);

        return {
            status: "success",
            message: "Authorized",
            authkey: authString,
            pubkey: decoded.identifier,
            kind: 0
        };

    } catch (error) {
		if (error instanceof Error && error.name === 'TokenExpiredError') {
			logger.debug(`isAuthkeyValid - Unauthorized request, token expired`);
            return { status: "error", message: "Token expired", authkey: "", pubkey: "", kind: 0 };
        } else {
			logger.debug(`isAuthkeyValid - Unauthorized request, invalid token`);
            return { status: "error", message: "Invalid token", authkey: "", pubkey: "", kind: 0 };
        }
    }
};

/**
 * Generates and saves a new password of the specified type to the database.
 * If a public key is provided and direct messaging is indicated, 
 * the new password will be sent to the provided public key.
 *
 * @param {string} [pubkey=""] - The public key to which to send the new password. Optional.
 * @param {boolean} [returnHashed=false] - Returns the hashed password instead of the plain text. Optional.
 * @param {boolean} [sendDM=false] - Indicates whether to send a direct message with the new password. Optional.
 * @param {boolean} [onlyGenerate=false] - Indicates whether to only generate the password without saving it to the database and sending a DM. Optional.
 * @param {number} [userid=0] - Change only this registered row instead of every row of the public key. Optional.
 * @returns {Promise<string>} The newly generated password, or an empty string if an error occurs or if the database update fails.
 * @throws {Error} If an error occurs during the password generation or the database update or sending the direct message.
 */
const generatePassword = async (tenant: string, pubkey :string, returnHashed: boolean = false, sendDM : boolean = false, onlyGenerate : boolean = false, checkActive : boolean = true, userid : number = 0): Promise<string> => {
    try {

		if (onlyGenerate) {
			if (returnHashed) return await hashString(crypto.randomBytes(20).toString('hex'), 'password');
			return crypto.randomBytes(20).toString('hex');
		}

		if (pubkey === undefined || pubkey === "") {return "";}

		if (pubkey.startsWith("npub")) pubkey = await dbSelect("SELECT hex FROM registered WHERE pubkey = ?", "hex", [pubkey]) as string;

		if (await isPubkeyValid(pubkey,false,true,checkActive) == false) {return "";}

		const credential = crypto.randomBytes(13).toString('hex');
		const hashedCredential = await hashString(credential, 'password');
		// Sent before it is saved: when nobody takes the message, the old one still works.
		if (sendDM && !await sendMessage(`Your new password: ${credential}`, pubkey, tenant)) return "";
		const update = await dbUpdate("registered", {"password" : hashedCredential}, userid > 0 ? ["id"] : ["hex"], [userid > 0 ? userid : pubkey]);
		if (update) await endSessions(pubkey);
		if (update){
			logger.debug(`generatePassword - New password generated and saved to database`);
			if (returnHashed) return hashedCredential;
			return credential;
		}
		return "";
    } catch (error) {
		logger.error(`generatePassword - Internal server error: ${error}`);
        return "";
    }
}


// Wrong one-time codes a key can get in OTC_TRIES_SECONDS, however many codes it asks for: from one
// address, and from all of them, so somebody else getting it wrong doesn't leave its owner out.
const OTC_MAX_TRIES = 10;
const OTC_MAX_TRIES_ALL = 30;
const OTC_TRIES_SECONDS = 60 * 60;
const OTC_SECONDS = 15 * 60;
// A code asked for again so soon isn't sent twice: the one on its way still works.
const OTC_PAUSE_SECONDS = 60;

/**
* Generates a one-time code for a key and sends it to the key by direct message. It replaces the previous one.
* @param {string} pubkey - The public key to which to send the OTC code.
* @param {string} ip - The address asking for it. A client that doesn't say the key with the code can only use it from there.
* @returns {Promise<false | Delivery[]>} The relays it was sent to and which ones took it, false if it wasn't sent.
*/
const generateOTC = async (tenant: string, pubkey: string, ip: string = "") : Promise<false | Delivery[]> => {

	if (pubkey === undefined || pubkey === "") {return false;}
	if (pubkey.startsWith("npub")) pubkey = await npubToHex(pubkey);
	if (!/^[0-9a-f]{64}$/i.test(pubkey)) {return false;}
	pubkey = pubkey.toLowerCase();

	if (await isPubkeyRegistered(pubkey) === false) return false;
    if (await isPubkeyBanned(pubkey) === true) return false;

	if (Number(await redisCore.get(`otc:tries:${pubkey}`)) >= OTC_MAX_TRIES_ALL || Number(await redisCore.get(`otc:tries:${pubkey}:${ip}`)) >= OTC_MAX_TRIES) {
		logger.warn(`generateOTC - Too many wrong codes, no new one for now: ${pubkey}`, "|", ip);
		return false;
	}

	if (ip) await redisCore.set(`otc:ip:${ip}`, pubkey, { EX: OTC_SECONDS });
	const onItsWay = await redisCore.get(`otc:sent:${pubkey}`);
	if (onItsWay && await redisCore.get(`otc:code:${pubkey}`)) return JSON.parse(onItsWay) as Delivery[];

    const otc = crypto.randomInt(100000, 1000000).toString()
	const hashedOTC = await hashString(otc, 'otc');
	
	await redisCore.set(`otc:code:${pubkey}`, hashedOTC, { EX: OTC_SECONDS });
	const relays = await deliverMessage(`${otc} is your code for ${getConfig(tenant, ["server", "host"])}. It works for ${OTC_SECONDS / 60} minutes. If you didn't ask for it, ignore this message.`, pubkey, tenant);
	if (!relays.some(item => item.ok)) {
		logger.warn(`generateOTC - The code could not be sent: ${pubkey}`);
		return false;
	}
	await redisCore.set(`otc:sent:${pubkey}`, JSON.stringify(relays), { EX: OTC_PAUSE_SECONDS });

    return relays;

};

/**
 * Checks a one-time code against the one its key was sent. Codes were looked up on their own,
 * so every guess was tried against all the codes waiting and nothing counted the wrong ones.
 * @param {string} otc - The one-time code to verify.
 * @param {string} pubkey - The key it was sent to (npub or hex). Without it, the last key asked for from the same address.
 * @param {string} ip - The address of the request.
 * @returns {Promise<string>} The hex pubkey the code belongs to, or an empty string if it is not valid.
 */
const verifyOTC = async (otc: unknown, pubkey: unknown = "", ip: string = ""): Promise<string> => {

	const code = typeof otc == "string" || typeof otc == "number" ? String(otc).trim() : "";
	if (code == "") return "";

	let key = typeof pubkey == "string" ? pubkey.trim() : "";
	if (key.startsWith("npub")) key = await npubToHex(key);
	if (key == "" && ip != "") key = await redisCore.get(`otc:ip:${ip}`) || "";
	key = key.toLowerCase();
	if (!HEX64.test(key)) return "";

	const storedHash = await redisCore.get(`otc:code:${key}`);
	if (!storedHash) return "";

	// Counted before looking, so guesses sent at once count too. No counter, no login.
	const mine = await redisCore.incrementWithExpire(`otc:tries:${key}:${ip}`, OTC_TRIES_SECONDS);
	if (mine == null || mine > OTC_MAX_TRIES) {
		logger.warn(`verifyOTC - Too many wrong codes: ${key}`, "|", ip);
		return "";
	}
	const tries = await redisCore.incrementWithExpire(`otc:tries:${key}`, OTC_TRIES_SECONDS);
	if (tries == null || tries > OTC_MAX_TRIES_ALL) {
		logger.warn(`verifyOTC - Too many wrong codes from everywhere: ${key}`, "|", ip);
		await redisCore.del(`otc:code:${key}`);
		return "";
	}

	if (await hashString(code, 'otc') != storedHash) return "";

	// Good for one use: only one request gets to delete it.
	if (!await redisCore.del(`otc:code:${key}`)) return "";
	await redisCore.del(`otc:sent:${key}`);
	await redisCore.del(`otc:tries:${key}`);
	await redisCore.del(`otc:tries:${key}:${ip}`);
    return key;
}

// "Stay signed in on this device".
const KEEP_SECONDS = 30 * 24 * 60 * 60;

/**
 * @param {string} identifier - The hex key signed in.
 * @param {boolean} allowed - Whether it is an admin. Only for information.
 * @param {boolean} keep - Whether it lasts 30 days, and not session.maxAge.
 */
const generateAuthToken = (identifier: string, allowed: boolean, keep: boolean = false): string => {
    const secretKey = getConfig(null, ["session", "secret"]);
    const expiresIn = keep ? KEEP_SECONDS : getConfig(null, ["session", "maxAge"]) /1000;
	

    return jwt.sign(
        keep ? { identifier, allowed, keep } : { identifier, allowed }, 
        secretKey,
        { expiresIn }
    );
};

export { 	getPasswordHashes,
			changePassword,
			isPasswordOf,
			isPubkeyValid, 
			getOffPasswordUser,
			isPubkeyRegistered, 
			isPubkeyAllowed,
			isPubkeyBanned,
			getPasswordUser, 
			isAuthkeyValid, 
			generatePassword,
			generateOTC,
			verifyOTC, 
			parseAuthHeader,
			getNostrToken,
			generateAuthToken,
			readAuthToken,
			isAuthTokenOld,
			authTokenLeft,
			endSessions
};