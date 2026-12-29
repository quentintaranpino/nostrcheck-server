// One-off import of the relay events from MySQL into the LMDB store (scripts/relay-lmdb-import.mjs).
//
// Three passes: requests to vanish (kind 62), deletions (kind 5), then everything else. The
// first two leave the marks and tombstones, so the third goes through the same write function
// as the relay with its rules on: replaced, deleted, vanished and expired events are resolved
// there and not here. Only active rows are read.
//
// Idempotent (an event already stored is a duplicate) and resumable: the position of each
// pass is kept in the store's meta. It can run while the relay is up in shadow mode.

import { getEventHash } from "nostr-tools";
import { RowDataPacket } from "mysql2/promise";

import { connect } from "../../database/core.js";
import { logger } from "../../logger.js";
import { MetadataEvent } from "../../../interfaces/relay.js";
import { StoreEnv } from "../../../interfaces/relaystore.js";
import { FOLLOWED_GRACE_SECONDS, GAP_MARK, IMPORT_CURSOR_PREFIX, IMPORT_DONE_MARK, ONLY_MARK, getFollowed, getStoreMark, isOnlyCopy, setFollowed, setStoreMark, wipeStore } from "./env.js";
import { putEvents } from "./write.js";

type ImportPass = "vanish" | "deletions" | "events";
const IMPORT_PASSES: ImportPass[] = ["vanish", "deletions", "events"];

interface ImportRow {
	event: MetadataEvent;
	receivedAt: number;
	checked: boolean;
}

interface ImportBatch {
	rows: ImportRow[];
	// Where the next batch starts; opaque to the importer, kept in meta.
	cursor: string;
	done: boolean;
}

// Where the rows come from. MySQL in production, an array in the tests.
type ImportSource = (pass: ImportPass, cursor: string, limit: number) => Promise<ImportBatch | null>;

type LostSource = (ids: string[]) => Promise<ImportRow[] | null>;

interface ImportOptions {
	batchSize?: number;
	pauseMs?: number;
	restart?: boolean;
	getScope: (tenantid: number) => number;
	now?: number;
	// Runs before a store with a gap is emptied: it may hold events MySQL never got. The
	// import stops if it says no.
	beforeWipe?: () => Promise<boolean>;
	// Each event left out because its rows don't give its id, to look at them later.
	onLost?: (id: string) => void;
}

interface ImportResult {
	status: "success" | "error";
	message: string;
	read: number;
	stored: number;
	// Rows not stored, by reason (duplicate, superseded, deleted, vanished, expired, id mismatch...),
	// and "replaced": stored, and then taken out by a newer version. Kept over a restart.
	skipped: { [reason: string]: number };
}

const IMPORT_STATEMENT_SECONDS = 30;

const COUNTS_MARK = "import:counts";

const cursorMark = (pass: ImportPass): string => `${IMPORT_CURSOR_PREFIX}${pass}`;

type TagFix = (tag: string[]) => string[];

const MARKERS = ["root", "reply", "mention"];
const same: TagFix = tag => tag;

// What the relay did to the tags of an event through the years, undone. Each list is one
// independent thing that may have happened, the first entry being nothing.
const EXTRA_FIXES: TagFix[] = [
	same,
	// The values after the second were stored joined by commas.
	tag => tag.length == 3 && tag[2].includes(",") ? [tag[0], tag[1], ...tag[2].split(",")] : tag,
];
const MARKER_FIXES: TagFix[] = [
	same,
	// ["e", id, "", "root"] lost its empty relay.
	tag => (tag[0] == "e" || tag[0] == "a") && tag.length == 3 && MARKERS.includes(tag[2]) ? [tag[0], tag[1], "", tag[2]] : tag,
];
const VALUE_FIXES: TagFix[] = [
	same,
	// A tag without a value.
	tag => tag.length == 2 && tag[1] == "" ? [tag[0]] : tag,
	// ["p", pubkey, "", name] lost its empty relay.
	tag => tag[0] == "p" && tag.length == 3 ? [tag[0], tag[1], "", tag[2]] : tag,
	// ["e", id, ""] and ["p", pubkey, ""] lost their empty end.
	tag => tag[0] == "e" && tag.length == 2 ? [...tag, ""] : tag,
	tag => tag[0] == "p" && tag.length == 2 ? [...tag, ""] : tag,
];
// The content was stored without the blanks around it.
const CONTENT_FIXES: [string, string][] = [["", ""], ["", " "], ["", "\n"], ["", "  "], ["", "\n\n"], ["", " \n"], [" ", ""], ["\n", ""]];

/**
 * Checks a row against its id and undoes what the tables lost of the event when it was
 * stored. Only a reading whose hash is the id counts, so nothing is made up. The signature
 * is not verified, the relay did that on arrival.
 * @param event - The event as rebuilt from the rows.
 * @returns The event whose hash is its id, or null when no reading of the row gives it.
 */
const repairEvent = (event: MetadataEvent): MetadataEvent | null => {
	try {
		if (getEventHash(event) == event.id) return event;
		// A list that changes nothing would only repeat the hashes of the one before.
		const readings = new Map<string, string[][]>();
		for (const extra of EXTRA_FIXES) for (const marker of MARKER_FIXES) for (const value of VALUE_FIXES) {
			const tags = event.tags.map(tag => value(marker(extra(tag))));
			readings.set(JSON.stringify(tags), tags);
		}
		for (const [before, after] of CONTENT_FIXES) for (const tags of readings.values()) {
			const reading = { ...event, tags, content: before + event.content + after };
			if (getEventHash(reading) == event.id) return reading;
		}
	} catch {
		return null;
	}
	return null;
};

const EVENT_COLUMNS = "id, event_id, pubkey, kind, created_at, content, sig, received_at, tenantid, checked";

// Puts the events of some rows together again, with their tags and metadata.
const rebuildEvents = async (eventRows: RowDataPacket[]): Promise<ImportRow[]> => {

	const pool = await connect("mysqlImportSource", "relay");
	const ids = eventRows.map(row => row.event_id);
	const [tagRows] = await pool.query<RowDataPacket[]>(`SET STATEMENT max_statement_time = ${IMPORT_STATEMENT_SECONDS} FOR
		SELECT event_id, tag_name, COALESCE(full_value, tag_value) AS tag_value, position, extra_values FROM eventtags WHERE event_id IN (?)`, [ids]);
	const [metaRows] = await pool.query<RowDataPacket[]>(`SET STATEMENT max_statement_time = ${IMPORT_STATEMENT_SECONDS} FOR
		SELECT event_id, metadata_type, metadata_value, position FROM eventmetadata WHERE event_id IN (?)`, [ids]);

	const tags = new Map<string, { position: number, tag: string[] }[]>();
	for (const row of tagRows) {
		// Same reading as selectEventsDB: extra_values is a JSON array of what follows the value.
		let rest: string[] = [];
		if (typeof row.extra_values == "string" && row.extra_values.trim().startsWith("[")) {
			try { rest = JSON.parse(row.extra_values); } catch { rest = [row.extra_values]; }
		} else if (row.extra_values) {
			rest = [row.extra_values];
		}
		const list = tags.get(row.event_id) || [];
		// Events sent again used to get their tags stored again: one row for each position.
		if (list.some(item => item.position == Number(row.position))) continue;
		list.push({ position: Number(row.position), tag: [row.tag_name, row.tag_value, ...rest] });
		tags.set(row.event_id, list);
	}

	const metadata = new Map<string, { [key: string]: { position: number, value: string }[] }>();
	for (const row of metaRows) {
		const entry = metadata.get(row.event_id) || {};
		(entry[row.metadata_type] = entry[row.metadata_type] || []).push({ position: Number(row.position), value: row.metadata_value });
		metadata.set(row.event_id, entry);
	}

	return eventRows.map(row => {
		const meta: { [key: string]: string[] } = {};
		for (const [type, values] of Object.entries(metadata.get(row.event_id) || {})) meta[type] = values.sort((a, b) => a.position - b.position).map(v => v.value);
		return {
			event: {
				id: row.event_id,
				pubkey: row.pubkey,
				created_at: Number(row.created_at),
				kind: Number(row.kind),
				tags: (tags.get(row.event_id) || []).sort((a, b) => a.position - b.position).map(t => t.tag),
				content: row.content ?? "",
				sig: row.sig,
				tenantid: Number(row.tenantid) || 0,
				metadata: meta,
			},
			// Seconds, whatever the row has.
			receivedAt: Math.floor(Number(row.received_at) > 1e11 ? Number(row.received_at) / 1000 : Number(row.received_at) || 0),
			checked: Number(row.checked) == 1,
		};
	});
};

/**
 * Reads batches of active events from MySQL with three plain queries each (events, their
 * tags, their metadata), no aggregation. Kinds 62 and 5 are walked by idx_kind_created_at;
 * the rest by primary key.
 */
const mysqlImportSource: ImportSource = async (pass, cursor, limit) => {

	const safeLimit = Math.max(1, Math.min(Number(limit) || 5000, 20000));
	let query: string;
	let params: number[];

	if (pass == "events") {
		query = `SELECT ${EVENT_COLUMNS} FROM events WHERE id > ? AND active = 1 AND kind NOT IN (5, 62) ORDER BY id LIMIT ${safeLimit}`;
		params = [Number(cursor) || 0];
	} else {
		const [createdAt, id] = cursor.split(":").map(part => Number(part) || 0);
		query = `SELECT ${EVENT_COLUMNS} FROM events WHERE kind = ? AND active = 1 AND (created_at > ? OR (created_at = ? AND id > ?)) ORDER BY created_at, id LIMIT ${safeLimit}`;
		params = [pass == "vanish" ? 62 : 5, createdAt, createdAt, id];
	}

	try {
		const pool = await connect("mysqlImportSource", "relay");
		const [eventRows] = await pool.query<RowDataPacket[]>(`SET STATEMENT max_statement_time = ${IMPORT_STATEMENT_SECONDS} FOR ${query}`, params);
		if (eventRows.length == 0) return { rows: [], cursor, done: true };

		const rows = await rebuildEvents(eventRows);
		const last = eventRows[eventRows.length - 1];
		return { rows, cursor: pass == "events" ? String(last.id) : `${last.created_at}:${last.id}`, done: eventRows.length < safeLimit };
	} catch (error) {
		logger.error(`mysqlImportSource - Error reading ${pass} after ${cursor}: ${error}`);
		return null;
	}
};

// Stores a batch and adds it to the counts. Returns why it could not be written, or "".
const storeRows = async (store: StoreEnv, batch: ImportRow[], options: Pick<ImportOptions, "getScope" | "now" | "onLost">, result: ImportResult): Promise<string> => {

	const skip = (reason: string) => { result.skipped[reason] = (result.skipped[reason] || 0) + 1; };

	// One transaction per scope; within a pass the order between scopes doesn't matter.
	const byScope = new Map<number, ImportRow[]>();
	for (const row of batch) {
		result.read++;
		const event = repairEvent(row.event);
		if (event == null) {
			skip("id mismatch");
			options.onLost?.(row.event.id);
			continue;
		}
		const scope = options.getScope(event.tenantid);
		const group = byScope.get(scope) || [];
		group.push({ ...row, event });
		byScope.set(scope, group);
	}

	for (const [scope, rows] of byScope) {
		const written = await putEvents(store, rows.map(row => row.event), { scope, enforce: true, now: options.now }, rows.map(row => ({ receivedAt: row.receivedAt, checked: row.checked })));
		for (const item of written) {
			// An event the store can not encode is left out; a failed transaction stops the import.
			if (item.status != "success" && item.message.startsWith("transaction failed")) return item.message;
			if (item.stored) result.stored++; else skip(item.message);
			if (item.replaced > 0) skip("replaced");
		}
	}
	return "";
};

/**
 * Imports every event of a source into the LMDB store and leaves the mark that tells the
 * shadow comparison the store is whole.
 * @param store - The store, opened for writing.
 * @param source - Where the rows come from (mysqlImportSource).
 * @param options.getScope - Scope of a tenant's events (getTenantScope).
 * @param options.batchSize - Rows per batch and per transaction, 5000 by default.
 * @param options.pauseMs - Rest between batches, so the relay and MySQL keep breathing.
 * @param options.restart - Forget the saved positions and read everything again.
 * @returns What was read, stored and skipped. On error the positions stay, run it again.
 */
const importEvents = async (store: StoreEnv, source: ImportSource, options: ImportOptions): Promise<ImportResult> => {

	const result: ImportResult = { status: "success", message: "", read: 0, stored: 0, skipped: {} };
	const batchSize = options.batchSize || 5000;

	if (isOnlyCopy(store)) return { ...result, status: "error", message: `the store has run without MySQL since ${getStoreMark(store, ONLY_MARK)} and is the only copy of its events: nothing was touched` };

	// The store missed events or deletions. Reading again only adds what is missing, it can't
	// tell what was deleted meanwhile: start from an empty store.
	const gap = getStoreMark(store, GAP_MARK);
	if (gap != null) {
		if (options.beforeWipe && !await options.beforeWipe()) return { ...result, status: "error", message: "the store has events MySQL does not, and they could not be written to it: nothing was emptied" };
		logger.warn(`importEvents - The store is out of date (${gap}), emptying it to import everything again`);
		wipeStore(store);
	}

	if (!options.restart && getStoreMark(store, IMPORT_DONE_MARK) != null) {
		return { ...result, message: `already imported on ${getStoreMark(store, IMPORT_DONE_MARK)}` };
	}

	if (!options.restart) {
		try {
			const before = JSON.parse(getStoreMark(store, COUNTS_MARK) || "{}");
			Object.assign(result, { read: Number(before.read) || 0, stored: Number(before.stored) || 0, skipped: before.skipped || {} });
		} catch { /* counts from zero */ }
	}

	let lastRead = Math.floor(Date.now() / 1000);
	for (const pass of IMPORT_PASSES) {

		let cursor = options.restart ? "" : getStoreMark(store, cursorMark(pass)) || "";
		if (cursor == "done") continue;
		logger.info(`importEvents - Pass ${pass} from ${cursor || "the start"}`);

		while (true) {
			lastRead = Math.floor(Date.now() / 1000);
			const batch = await source(pass, cursor, batchSize);
			if (batch == null) return { ...result, status: "error", message: `reading ${pass} failed after ${cursor || "the start"}` };

			const failed = await storeRows(store, batch.rows, options, result);
			if (failed) return { ...result, status: "error", message: `writing ${pass} failed after ${cursor || "the start"}: ${failed}` };

			cursor = batch.cursor;
			if (!await setStoreMark(store, cursorMark(pass), batch.done ? "done" : cursor)) {
				return { ...result, status: "error", message: `saving the position of ${pass} failed` };
			}
			await setStoreMark(store, COUNTS_MARK, JSON.stringify({ read: result.read, stored: result.stored, skipped: result.skipped }));
			logger.info(`importEvents - Pass ${pass} at ${cursor}: ${result.read} read, ${result.stored} stored`);
			if (batch.done) break;
			if (options.pauseMs) await new Promise(resolve => setTimeout(resolve, options.pauseMs));
		}
	}

	if (getStoreMark(store, GAP_MARK) != null) {
		return { ...result, status: "error", message: `the relay could not follow the import (${getStoreMark(store, GAP_MARK)}), run it again` };
	}
	// Whole up to the last read. A relay in shadow mode moves this forward by itself; without
	// one, whatever MySQL takes from here on is missing (see checkFollowed in shadow.ts).
	const followed = lastRead - FOLLOWED_GRACE_SECONDS;
	if (getFollowed(store) < followed) await setFollowed(store, followed);

	if (!await setStoreMark(store, IMPORT_DONE_MARK, new Date().toISOString())) {
		return { ...result, status: "error", message: "saving the import mark failed" };
	}
	return result;
};

/**
 * Active events by id, for importLost.
 * @returns Their rows, or null on error.
 */
const mysqlLostSource: LostSource = async (ids) => {
	try {
		const pool = await connect("mysqlImportSource", "relay");
		const [eventRows] = await pool.query<RowDataPacket[]>(`SET STATEMENT max_statement_time = ${IMPORT_STATEMENT_SECONDS} FOR
			SELECT ${EVENT_COLUMNS} FROM events WHERE event_id IN (?) AND active = 1`, [ids]);
		return eventRows.length == 0 ? [] : await rebuildEvents(eventRows);
	} catch (error) {
		logger.error(`mysqlLostSource - Error reading ${ids.length} events: ${error}`);
		return null;
	}
};

/**
 * Tries again the events an import left out, once repairEvent knows how to read more of
 * them. They go through the rules of the relay, like in the import.
 * @param store - The store, opened for writing.
 * @param source - Where the rows come from (mysqlLostSource).
 * @param ids - What the import gave to onLost.
 * @param options - Same as importEvents. onLost gets the ones that still can't be read.
 * @returns What was read, stored and skipped. On error, run it again with the same ids.
 */
const importLost = async (store: StoreEnv, source: LostSource, ids: string[], options: Pick<ImportOptions, "batchSize" | "pauseMs" | "getScope" | "now" | "onLost">): Promise<ImportResult> => {

	const result: ImportResult = { status: "success", message: "", read: 0, stored: 0, skipped: {} };
	const batchSize = options.batchSize || 2000;
	const pending = [...new Set(ids)];

	for (let from = 0; from < pending.length; from += batchSize) {
		const rows = await source(pending.slice(from, from + batchSize));
		if (rows == null) return { ...result, status: "error", message: `reading failed after ${from} events` };
		const failed = await storeRows(store, rows, options, result);
		if (failed) return { ...result, status: "error", message: `writing failed after ${from} events: ${failed}` };
		if (options.pauseMs) await new Promise(resolve => setTimeout(resolve, options.pauseMs));
	}
	return result;
};

export { importEvents, importLost, mysqlImportSource, mysqlLostSource, repairEvent };
export type { ImportSource, LostSource, ImportBatch, ImportRow, ImportPass, ImportResult };
