// The way back: events only the LMDB store has, written to MySQL.
//
// With relay.storage = "lmdb" an event gets its OK when the store has it, and MySQL takes it
// up to some minutes later. If the process dies in between, the store holds the only copy.
// Looked for at every start, and before an import empties the store.

import { MetadataEvent } from "../../../interfaces/relay.js";
import { StoreEnv } from "../../../interfaces/relaystore.js";
import { SEQ_MAX, seqKey } from "./keys.js";
import { FLAG_SCOPED, decodeRecord } from "./record.js";

// How long an event can wait for MySQL: the load after a start, busy workers, retries.
const RESTORE_WINDOW_SECONDS = 2 * 60 * 60;
// An import gives high positions to old events: this many of them in a row and it is over.
const RESTORE_OLD_IN_A_ROW = 20000;
const RESTORE_BATCH = 500;

interface RestoreTarget {
	// Which of these ids MySQL has. Throws when it can't tell.
	getStored: (ids: string[]) => Promise<Set<string>>;
	// Deleted by its author, or by a request to vanish, as far as MySQL knows.
	isGone: (event: MetadataEvent, tenantid?: number) => Promise<boolean>;
	save: (events: MetadataEvent[]) => Promise<number>;
}

interface RestoreResult { status: "success" | "error"; message: string; checked: number; restored: number }

/** Events received since a time, newest first, in batches. */
const readReceivedSince = function* (store: StoreEnv, since: number): Generator<{ event: MetadataEvent, scope: number }[]> {
	let batch: { event: MetadataEvent, scope: number }[] = [];
	let old = 0;
	let last = SEQ_MAX;
	while (old < RESTORE_OLD_IN_A_ROW) {
		// Page by page: a cursor left open while MySQL answers keeps old pages from being reused.
		const page = Array.from(store.ev.getRange({ start: seqKey(last), end: seqKey(0), reverse: true, limit: RESTORE_BATCH }));
		if (page.length == 0) break;
		last = page[page.length - 1].key.readUIntBE(0, 6) - 1;
		for (const { value } of page) {
			const record = decodeRecord(value);
			if (record.received_at < since) { old++; continue; }
			old = 0;
			batch.push({ event: { ...JSON.parse(record.json), tenantid: record.tenantid, metadata: record.metadata }, scope: (record.flags & FLAG_SCOPED) != 0 ? record.tenantid : 0 });
		}
		if (batch.length >= RESTORE_BATCH) { yield batch; batch = []; }
		if (last < 1) break;
	}
	if (batch.length > 0) yield batch;
};

/**
 * Writes to MySQL the recent events only the store has.
 * @param store - The store.
 * @param followed - When the store was last known to follow the relay, in seconds.
 * @param target - MySQL.
 * @returns error when some event could not be written: the store must not be emptied yet.
 */
const restoreToMySQL = async (store: StoreEnv, followed: number, target: RestoreTarget): Promise<RestoreResult> => {
	const result: RestoreResult = { status: "success", message: "", checked: 0, restored: 0 };
	const since = Math.max(0, followed - RESTORE_WINDOW_SECONDS);
	try {
		for (const batch of readReceivedSince(store, since)) {
			result.checked += batch.length;
			const stored = await target.getStored(batch.map(item => item.event.id));
			const missing: MetadataEvent[] = [];
			for (const { event, scope } of batch) {
				if (stored.has(event.id) || await target.isGone(event, scope != 0 ? scope : undefined)) continue;
				missing.push(event);
			}
			if (missing.length == 0) continue;
			await target.save(missing);
			const now = await target.getStored(missing.map(event => event.id));
			result.restored += now.size;
			if (now.size < missing.length) return { ...result, status: "error", message: `${missing.length - now.size} events could not be written to MySQL` };
		}
	} catch (error) {
		return { ...result, status: "error", message: `${error}` };
	}
	return result;
};

export { RESTORE_WINDOW_SECONDS, restoreToMySQL };
export type { RestoreTarget, RestoreResult };
