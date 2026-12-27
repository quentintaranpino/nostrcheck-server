import { dbMultiSelect } from "./database/core.js";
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

export { LISTED_ROW, PENDING_ROW, hasAccount };
