import { dbMultiSelect } from "./database/core.js";
import { getConfig } from "./config/core.js";
import { hextoNpub } from "./nostr/NIP19.js";
import { PENDING_PAYMENT } from "./payments/ledger.js";

// Rows of `registered` waiting for their one-time code or their payment. Anyone can
// start a registration for any key: until it is finished it counts for nothing.
const PENDING_ROW = "(active = 0 and (pendingotc = 1 or comments = '" + PENDING_PAYMENT + "'))";

// A key is banned through its account, or through `pubkeys` when it had none. Apart and not in a
// UNION, or MariaDB runs the list again for every row.
const bannedHexes = (table: string): string =>
	`SELECT k.hex FROM banned b JOIN ${table} k ON k.id = CAST(b.originid AS UNSIGNED) WHERE b.origintable = '${table}' AND b.active = 1`;

// Rows of `registered` that can be shown to anyone: banned people stay out of the lists.
const LISTED_ROW = `(active = 1 AND hex NOT IN (${bannedHexes("registered")}) AND hex NOT IN (${bannedHexes("pubkeys")}))`;

/**
 * Whether a key has an address here, with its registration finished. One an admin
 * deactivated still counts: what it may do is checked apart (isPubkeyValid).
 */
const hasAccount = async (hex: string): Promise<boolean> =>
	!!hex && (await dbMultiSelect(["id"], "registered", `hex = ? and not ${PENDING_ROW}`, [hex], true)).length > 0;

/** The domains where a key has an address, with its registration finished. */
const accountDomains = async (hex: string): Promise<string[]> =>
	hex ? (await dbMultiSelect(["domain"], "registered", `hex = ? and not ${PENDING_ROW}`, [hex], false)).map(row => String(row.domain)) : [];

/**
 * Why somebody whose address was switched off can't sign in, and who to ask. Only for whoever
 * has just proved to be that person.
 * @returns "" when none of the addresses of the key is off.
 */
const offMessage = async (hex: string): Promise<string> => {
	if (!hex) return "";
	const [row] = await dbMultiSelect(["registered.username AS username", "registered.domain AS domain", "doubts.why AS why"],
		"registered LEFT JOIN doubts ON doubts.originid = registered.id AND doubts.decision = 'off'", `registered.hex = ? AND registered.active = 0 AND NOT ${PENDING_ROW}`, [hex], true);
	if (!row) return "";
	const contact = String(getConfig(null, ["server", "legal", "email"]) || "") || await hextoNpub(String(getConfig(null, ["server", "pubkey"]) || ""));
	return `${row.username}@${row.domain} is switched off.${row.why ? ` The reason given is "${row.why}".` : ""}${contact ? ` If this is a mistake, write to ${contact}.` : ""}`;
};

/** The key a name has on a domain, "" when nobody has it. */
const getAddressKey = async (name: string, domain: string): Promise<string> => {
	// registered.username is latin1: a name outside it can't be registered, and
	// comparing it there is a collation error rather than a miss.
	if (/[^\x20-\xFF]/.test(name)) return "";
	return (await dbMultiSelect(["hex"], "registered", `username = ? and domain = ? and ${LISTED_ROW}`, [name, domain]))[0]?.hex?.toLowerCase() || "";
};

export { LISTED_ROW, PENDING_ROW, accountDomains, getAddressKey, hasAccount, offMessage };
