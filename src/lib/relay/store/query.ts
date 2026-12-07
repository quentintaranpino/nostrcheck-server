// Read path of the relay LMDB store: a NIP-01 filter becomes a plan (a set of cursors over
// one index, each walking newest first), the cursors are merged by created_at and every
// candidate is checked against the whole filter before it counts.
//
// The plan only has to cover a superset of the matches; matchFilter has the last word, so a
// planner mistake can cost time but not a wrong event. Everything here is synchronous: a
// query runs inside one read snapshot. It is meant for worker threads.
//
// No logger here (see env.ts).

import { Event, Filter, matchFilter } from "nostr-tools";

import { StoreDB, StoreEnv, StoreIv, StoreQueryOptions, StoreQueryResult } from "../../../interfaces/relaystore.js";
import { TS_SEQ_LENGTH, U16_MAX, U32_MAX, idKey, isHex64, isU16, kcPrefix, pkcPrefix, reverseRange, seqKey } from "./keys.js";
import { decodeIv, decodeRecordHeader, getRecordJson } from "./record.js";

const DEFAULT_MAX_CURSORS = 4096;
const DEFAULT_BUDGET_MS = 4000;
const BUDGET_CHECK_EVERY = 64;

// A position in one index. `key` ends in ts + seq and is null once the walk is over. `value`
// is the entry's iv (tenant, kind, flags), null for point lookups that have none.
interface StoreCursor {
	key: Buffer | null;
	value: Buffer | null;
	advance: () => void;
	close: () => void;
}

interface StorePlan {
	name: string;
	cursors: StoreCursor[];
}

interface FilterRun {
	rows: { event: Event, seq: number }[];
	more: boolean;
	complete: boolean;
	plan: string;
	scanned: number;
}

interface QueryContext {
	store: StoreEnv;
	options: StoreQueryOptions;
	now: number;
	deadline: number;
	maxCursors: number;
}

/**
 * A cursor over the entries of a prefix between since and until, newest first.
 */
const rangeCursor = (db: StoreDB, prefix: Buffer, since: number, until: number): StoreCursor => {
	const iterator = db.getRange({ ...reverseRange(prefix, since, until), reverse: true })[Symbol.iterator]();
	const cursor: StoreCursor = {
		key: null,
		value: null,
		advance: () => {
			const next = iterator.next();
			if (next.done) {
				cursor.key = null;
				cursor.value = null;
				return;
			}
			cursor.key = next.value.key;
			cursor.value = next.value.value;
		},
		close: () => { if (iterator.return) iterator.return(); },
	};
	cursor.advance();
	return cursor;
};

/**
 * A cursor over entries already looked up (ts + seq, 10 bytes each).
 */
const listCursor = (entries: Buffer[]): StoreCursor => {
	entries.sort((a, b) => Buffer.compare(b, a));
	let position = 0;
	const cursor: StoreCursor = {
		key: entries.length > 0 ? entries[0] : null,
		value: null,
		advance: () => {
			position++;
			cursor.key = position < entries.length ? entries[position] : null;
		},
		close: () => { position = entries.length; },
	};
	return cursor;
};

// Order of two cursors by the ts + seq at the end of their keys.
const compareCursors = (a: StoreCursor, b: StoreCursor): number => {
	const ka = a.key as Buffer;
	const kb = b.key as Buffer;
	return ka.compare(kb, kb.length - TS_SEQ_LENGTH, kb.length, ka.length - TS_SEQ_LENGTH, ka.length);
};

// Max-heap of cursors: the one with the newest entry on top.
const heapDown = (heap: StoreCursor[], index: number): void => {
	const size = heap.length;
	while (true) {
		const left = index * 2 + 1;
		const right = left + 1;
		let top = index;
		if (left < size && compareCursors(heap[left], heap[top]) > 0) top = left;
		if (right < size && compareCursors(heap[right], heap[top]) > 0) top = right;
		if (top == index) return;
		const swap = heap[index];
		heap[index] = heap[top];
		heap[top] = swap;
		index = top;
	}
};

const buildHeap = (cursors: StoreCursor[]): StoreCursor[] => {
	const heap = cursors.filter(cursor => cursor.key != null);
	for (let i = (heap.length >> 1) - 1; i >= 0; i--) heapDown(heap, i);
	return heap;
};

/**
 * The kinds a pubkey has events of, found by jumping from one kind to the next in `pkc`
 * (seek pubkey | kind + 1). Saves a whole pubkey + created_at index.
 */
const getAuthorKinds = (store: StoreEnv, pubkey: string): number[] => {
	const kinds: number[] = [];
	const prefix = pkcPrefix(pubkey);
	let kind = 0;
	while (kind <= U16_MAX) {
		const first = Array.from(store.pkc.getKeys({ start: pkcPrefix(pubkey, kind), limit: 1 }))[0];
		if (first == undefined || first.compare(prefix, 0, 32, 0, 32) != 0) break;
		kind = first.readUInt16BE(32);
		kinds.push(kind);
		kind++;
	}
	return kinds;
};

const uniqueKinds = (filter: Filter): number[] | null =>
	Array.isArray(filter.kinds) ? Array.from(new Set(filter.kinds.filter(kind => isU16(kind)))) : null;

const uniqueHex = (values: unknown): string[] =>
	Array.isArray(values) ? Array.from(new Set(values.filter(value => isHex64(value)))) : [];

/**
 * Picks the plan of a filter: which index to walk and with how many cursors.
 * @returns The plan, or null when this version has no plan for the filter.
 */
const planFilter = (ctx: QueryContext, filter: Filter, since: number, until: number): StorePlan | null => {
	const { store } = ctx;

	// 1. ids: point lookups.
	if (Array.isArray(filter.ids)) {
		const entries: Buffer[] = [];
		for (const id of uniqueHex(filter.ids)) {
			const pointer = store.id.get(idKey(id));
			if (pointer == undefined) continue;
			const ts = pointer.readUInt32BE(0);
			if (ts < since || ts > until) continue;
			entries.push(pointer);
		}
		return { name: "ids", cursors: [listCursor(entries)] };
	}

	const kinds = uniqueKinds(filter);

	if (Array.isArray(filter.authors)) {
		const authors = uniqueHex(filter.authors);

		// 4. authors + kinds: one cursor per pair.
		if (kinds != null && authors.length * kinds.length <= ctx.maxCursors) {
			const cursors: StoreCursor[] = [];
			for (const author of authors) for (const kind of kinds) cursors.push(rangeCursor(store.pkc, pkcPrefix(author, kind), since, until));
			return { name: "authors+kinds", cursors };
		}

		// 5. authors alone: the kinds of each author first, then as above.
		if (kinds == null && authors.length <= ctx.maxCursors) {
			const pairs: [string, number][] = [];
			for (const author of authors) {
				for (const kind of getAuthorKinds(store, author)) pairs.push([author, kind]);
				if (pairs.length > ctx.maxCursors) break;
			}
			if (pairs.length <= ctx.maxCursors) return { name: "authors", cursors: pairs.map(([author, kind]) => rangeCursor(store.pkc, pkcPrefix(author, kind), since, until)) };
		}

		// Too many cursors: walk by kind, or by time, and check the author on each event.
		if (kinds != null && kinds.length <= ctx.maxCursors) return { name: "kinds(authors)", cursors: kinds.map(kind => rangeCursor(store.kc, kcPrefix(kind), since, until)) };
		return { name: "time(authors)", cursors: [rangeCursor(store.ca, Buffer.alloc(0), since, until)] };
	}

	return null;
};

/**
 * Runs one filter: merges the cursors of its plan newest first and keeps what matches, up
 * to the limit. Events that share the created_at of the last one are all read before the
 * cut, so the lowest ids stay (NIP-01).
 */
const runFilter = (ctx: QueryContext, filter: Filter, limit: number): FilterRun | null => {

	const since = Number.isInteger(filter.since) ? Math.max(0, filter.since as number) : 0;
	const until = Number.isInteger(filter.until) ? Math.min(filter.until as number, U32_MAX) : U32_MAX;
	if (limit <= 0 || since > until) return { rows: [], more: false, complete: true, plan: "none", scanned: 0 };

	const plan = planFilter(ctx, filter, since, until);
	if (plan == null) return null;

	const { store, options, now } = ctx;
	const kinds = uniqueKinds(filter);
	const kindSet = kinds != null ? new Set(kinds) : null;
	const rows: { event: Event, seq: number }[] = [];
	const seen = new Set<number>();
	let scanned = 0;
	let more = false;
	let timedOut = false;
	let boundary = -1;

	const heap = buildHeap(plan.cursors);
	try {
		while (heap.length > 0) {

			if (scanned % BUDGET_CHECK_EVERY == 0 && Date.now() > ctx.deadline) {
				timedOut = true;
				break;
			}

			const cursor = heap[0];
			const key = cursor.key as Buffer;
			const ts = key.readUInt32BE(key.length - TS_SEQ_LENGTH);
			const seq = key.readUIntBE(key.length - 6, 6);
			const iv: StoreIv | null = cursor.value != null ? decodeIv(cursor.value) : null;

			cursor.advance();
			if (cursor.key == null) {
				const last = heap.pop() as StoreCursor;
				if (heap.length > 0) heap[0] = last;
			}
			heapDown(heap, 0);

			// Everything left is older than the last event kept: the limit is settled once
			// one of them is known to match.
			const pastLimit = rows.length >= limit && ts < boundary;

			if (seen.has(seq)) continue;
			seen.add(seq);
			scanned++;

			// What the index entry already tells, before reading the event.
			if (iv != null) {
				if (options.tenantid != undefined && iv.tenantid != options.tenantid) continue;
				if (kindSet != null && !kindSet.has(iv.kind)) continue;
			}

			const record = store.ev.get(seqKey(seq));
			if (record == undefined) continue;
			const header = decodeRecordHeader(record);
			if (options.tenantid != undefined && header.tenantid != options.tenantid) continue;
			// NIP-40
			if (header.expiration != 0 && header.expiration < now) continue;

			const event = JSON.parse(getRecordJson(record)) as Event;
			if (!matchFilter(filter, event)) continue;

			if (pastLimit) {
				more = true;
				break;
			}

			rows.push({ event, seq });
			if (rows.length == limit) boundary = ts;
		}
	} finally {
		for (const cursor of plan.cursors) cursor.close();
	}

	rows.sort(compareRows);
	if (rows.length > limit) {
		rows.length = limit;
		more = true;
	}

	return { rows, more, complete: !more && !timedOut, plan: plan.name, scanned };
};

// Newest first; on the same created_at, lowest id first (NIP-01).
const compareRows = (a: { event: Event }, b: { event: Event }): number =>
	b.event.created_at - a.event.created_at || (a.event.id < b.event.id ? -1 : a.event.id > b.event.id ? 1 : 0);

/**
 * Answers a REQ from the store.
 * @param store - The store (read-only is enough).
 * @param filters - NIP-01 filters, each with its own limit.
 * @param maxLimit - The relay's max_limit: cap of each filter and of the whole answer.
 * @param options - Tenant, time budget and cursor cap.
 * @returns The events newest first, `more` when a limit left matching events out,
 * `complete` when there are none left, and the plan and work of each filter. `unsupported`
 * when a filter has no plan yet.
 */
const queryEvents = (store: StoreEnv, filters: Filter[], maxLimit: number, options: StoreQueryOptions = {}): StoreQueryResult => {

	const started = Date.now();
	const result: StoreQueryResult = { status: "success", message: "", events: [], more: false, complete: true, plans: [], scanned: 0, ms: 0 };
	const ctx: QueryContext = {
		store,
		options,
		now: options.now ?? Math.floor(started / 1000),
		deadline: started + (options.budgetMs ?? DEFAULT_BUDGET_MS),
		maxCursors: options.maxCursors ?? DEFAULT_MAX_CURSORS,
	};

	const merged = new Map<number, { event: Event, seq: number }>();

	try {
		for (const filter of filters) {
			if (typeof filter.search == "string" && filter.search != "") {
				return { ...result, status: "unsupported", message: "search", complete: false, ms: Date.now() - started };
			}
			const limit = Math.min(filter.limit != undefined ? filter.limit : maxLimit, maxLimit);
			const run = runFilter(ctx, filter, limit);
			if (run == null) {
				return { ...result, status: "unsupported", message: "no plan", complete: false, ms: Date.now() - started };
			}
			result.plans.push(run.plan);
			result.scanned += run.scanned;
			if (run.more) result.more = true;
			if (!run.complete) result.complete = false;
			for (const row of run.rows) merged.set(row.seq, row);
		}
	} catch (error) {
		return { ...result, status: "error", message: `${error}`, events: [], more: false, complete: false, ms: Date.now() - started };
	}

	const rows = Array.from(merged.values()).sort(compareRows);
	if (rows.length > maxLimit) {
		rows.length = maxLimit;
		result.more = true;
	}
	result.events = rows.map(row => row.event);
	result.complete = result.complete && !result.more;
	result.ms = Date.now() - started;
	return result;
};

export { DEFAULT_MAX_CURSORS, DEFAULT_BUDGET_MS, getAuthorKinds, queryEvents };
export type { StoreCursor, StorePlan };
