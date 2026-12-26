import { dbMultiSelect } from "./database/core.js";
import { PENDING_PAYMENT } from "./payments/ledger.js";

// Rows of `registered` waiting for their one-time code or their payment. Anyone can
// start a registration for any key: until it is finished it counts for nothing.
const PENDING_ROW = "(active = 0 and (pendingotc = 1 or comments = '" + PENDING_PAYMENT + "'))";

/**
 * Whether a key has an address here, with its registration finished. One an admin
 * deactivated still counts: what it may do is checked apart (isPubkeyValid).
 */
const hasAccount = async (hex: string): Promise<boolean> =>
	!!hex && (await dbMultiSelect(["id"], "registered", `hex = ? and not ${PENDING_ROW}`, [hex], true)).length > 0;

export { PENDING_ROW, hasAccount };
