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

import { StoreDB, StoreEnv, StoreIv, StoreQueryOptions, StoreQueryResult, StoreRecordsResult } from "../../../interfaces/relaystore.js";
import { TS_SEQ_LENGTH, U16_MAX, U32_MAX, adKey, caKey, idKey, isAddressableKind, isHex64, isReplaceableKind, isU16, kcPrefix, pkcPrefix, reverseRange, seqKey, tgPrefix } from "./keys.js";
import { Search, getSearchWords, isInLanguage, isWordKind, parseSearch, phraseScore, searchScore } from "../../nostr/NIP50.js";
import { getStoreScopes } from "./env.js";
import { decodeIv, decodeRecord, decodeRecordHeader, decodeSummary, getRecordJson } from "./record.js";
import { areWordsReady, findWords, hasWords } from "./words.js";
import { PRIVATE_KINDS } from "../../../interfaces/nostr.js";

const DEFAULT_MAX_CURSORS = 4096;
const DEFAULT_BUDGET_MS = 4000;
const BUDGET_CHECK_EVERY = 64;
// Point lookups an address filter may cost before it is walked as any other filter.
const ADDRESS_MAX_LOOKUPS = 256;
const SINGLE_LETTER_TAG = /^#[a-zA-Z]$/;
// Tags that point at one thing are tried before the crowded ones.
const POINTING_TAGS = "eadpx";
// Choosing between indexes: how much of each one is read to guess its size, and the size that
// is good enough to stop looking.
const PROBE_CURSORS = 16;
const PROBE_ENTRIES = 512;
const PROBE_GOOD_ENOUGH = 64;
const PROBE_MAX_AUTHORS = 64;
const KIND_WALK_COST = 8;
// Nothing on Nostr is older than this: what an open since reaches back to.
const FIRST_EVENTS = 1600000000;
// Once the limit is full the walk only goes on to know whether there is more: not for long.
const MORE_MAX_SCANNED = 2000;
// Cap of the answers to several filters together, over the max_limit each one has.
const MAX_TOTAL = 10000;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
// NIP-50: how many events a search may read, as well as its time.
const SEARCH_MAX_SCANNED = 50000;
// With the words indexed, the best matches are picked among this many at least.
const SEARCH_MIN_RANKED = 100;
// A word in fewer events than this is walked before the authors or the tags of the filter.
const SEARCH_RARE_WORD = 2000;
// Without kinds a search only looks at the kinds people write text in.
const SEARCH_DEFAULT_KINDS = [0, 1, 30023];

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
	// The tag filter the plan already guarantees, if any: its entries come from that tag.
	tag?: string;
}

interface FilterRun {
	rows: { event: Event, json: string, seq: number, score?: number }[];
	more: boolean;
	complete: boolean;
	timedOut: boolean;
	bytes: number;
	plan: string;
	scanned: number;
}

interface QueryContext {
	store: StoreEnv;
	options: StoreQueryOptions;
	now: number;
	// Both are set for each filter, see queryEvents.
	deadline: number;
	maxBytes: number;
	maxCursors: number;
	excludeTenants: Set<number> | null;
	hiddenPubkeys: Set<string> | null;
	hiddenIds: Set<string> | null;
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

const uniqueStrings = (values: unknown): string[] | null =>
	Array.isArray(values) ? Array.from(new Set(values.filter(value => typeof value == "string"))) : null;

const uniqueHex = (values: unknown): string[] =>
	Array.isArray(values) ? Array.from(new Set(values.filter(value => isHex64(value)))) : [];

// A way to walk a filter: an index and its ranges.
interface PlanCandidate {
	name: string;
	count: number;
	open: (index: number) => StoreCursor;
	tag?: string;
	// What an entry costs next to one of a tag, which tells its kind without opening the event.
	cost?: number;
}

const openCandidate = (candidate: PlanCandidate): StorePlan =>
	({ name: candidate.name, cursors: Array.from({ length: candidate.count }, (_, index) => candidate.open(index)), tag: candidate.tag });

/**
 * About how many entries a candidate would walk, from the newest ones of some of its ranges:
 * the exact number when they end soon, their pace carried on back to `since` when they don't.
 */
const estimateSize = (candidate: PlanCandidate, since: number): number => {
	const sampled = Math.min(candidate.count, PROBE_CURSORS);
	if (sampled == 0) return 0;
	const each = Math.ceil(PROBE_ENTRIES / sampled);
	let size = 0;
	for (let i = 0; i < sampled; i++) {
		const cursor = candidate.open(Math.floor(i * candidate.count / sampled));
		try {
			let read = 0;
			let first = 0;
			let last = 0;
			while (cursor.key != null && read < each) {
				last = cursor.key.readUInt32BE(cursor.key.length - TS_SEQ_LENGTH);
				if (read == 0) first = last;
				read++;
				cursor.advance();
			}
			size += cursor.key == null ? read : read * Math.max(1, (first - Math.max(since, FIRST_EVENTS)) / Math.max(1, first - last));
		} finally {
			cursor.close();
		}
	}
	return size * candidate.count / sampled;
};

const pickCandidate = (candidates: PlanCandidate[], since: number): PlanCandidate => {
	let best = candidates[0];
	let bestSize = Infinity;
	if (candidates.length == 1) return best;
	for (const candidate of candidates) {
		const size = estimateSize(candidate, since) * (candidate.cost ?? 1);
		if (size < bestSize) {
			best = candidate;
			bestSize = size;
		}
		if (size <= PROBE_GOOD_ENOUGH) break;
	}
	return best;
};

/**
 * Picks the plan of a filter: which index to walk and with how many cursors.
 * @returns The plan. There is always one: the last resort is a walk by time.
 */
const planFilter = (ctx: QueryContext, filter: Filter, since: number, until: number): StorePlan => {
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
	const authors = Array.isArray(filter.authors) ? uniqueHex(filter.authors) : null;

	// 2. Current versions: only replaceable or addressable kinds, with their authors (and
	// their d tags when addressable). Point lookups in `ad`, one per scope the reader sees.
	if (kinds != null && authors != null && kinds.length > 0 && kinds.every(kind => isReplaceableKind(kind) || isAddressableKind(kind))) {
		const dValues = uniqueStrings((filter as Record<string, unknown>)["#d"]);
		const scopes = getStoreScopes(store);
		const perAuthor = kinds.reduce((sum, kind) => sum + (isAddressableKind(kind) ? (dValues?.length ?? Infinity) : 1), 0);
		if (perAuthor * authors.length * scopes.length <= ADDRESS_MAX_LOOKUPS) {
			const entries: Buffer[] = [];
			for (const scope of scopes) for (const author of authors) for (const kind of kinds) {
				for (const d of isAddressableKind(kind) ? dValues as string[] : [""]) {
					const current = store.ad.get(adKey(scope, kind, author, d));
					if (current == undefined) continue;
					const ts = current.readUInt32BE(0);
					if (ts < since || ts > until) continue;
					entries.push(current.subarray(0, TS_SEQ_LENGTH));
				}
			}
			// An event without a d tag has the address of an empty one, and #d doesn't match it.
			return { name: "address", cursors: [listCursor(entries)], tag: kinds.every(kind => isAddressableKind(kind)) && !dValues?.includes("") ? "d" : undefined };
		}
	}

	// 3. Tags. A filter with tags can be walked by any of them, by its authors or by its kinds,
	// and one may hold a handful of events where another holds millions (a reaction's #k, a
	// crowded #t): the smallest drives, and the rest of the filter is checked on each entry.
	const tags: PlanCandidate[] = [];
	for (const key of Object.keys(filter)) {
		if (!SINGLE_LETTER_TAG.test(key)) continue;
		const values = uniqueStrings((filter as Record<string, unknown>)[key]);
		if (values == null || values.length > ctx.maxCursors) continue;
		tags.push({ name: `tag:${key[1]}`, count: values.length, open: index => rangeCursor(store.tg, tgPrefix(key[1], values[index]), since, until), tag: key[1] });
	}
	if (tags.length > 0) {
		const isPointing = (candidate: PlanCandidate): boolean => POINTING_TAGS.includes(candidate.tag as string);
		const candidates = tags.filter(isPointing);
		if (authors != null && kinds != null && authors.length * kinds.length <= ctx.maxCursors) {
			candidates.push({ name: "authors+kinds", count: authors.length * kinds.length, open: index => rangeCursor(store.pkc, pkcPrefix(authors[Math.floor(index / kinds.length)], kinds[index % kinds.length]), since, until) });
		} else if (authors != null && kinds == null && authors.length <= PROBE_MAX_AUTHORS) {
			const pairs = authors.flatMap(author => getAuthorKinds(store, author).map(kind => [author, kind] as [string, number]));
			if (pairs.length <= ctx.maxCursors) candidates.push({ name: "authors", count: pairs.length, open: index => rangeCursor(store.pkc, pkcPrefix(...pairs[index]), since, until) });
		}
		candidates.push(...tags.filter(tag => !isPointing(tag)));
		if (authors == null && kinds != null && kinds.length <= ctx.maxCursors) candidates.push({ name: "kinds", count: kinds.length, open: index => rangeCursor(store.kc, kcPrefix(kinds[index]), since, until), cost: KIND_WALK_COST });
		return openCandidate(pickCandidate(candidates, since));
	}

	if (authors != null) {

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

	// 6. kinds alone: one cursor per kind.
	if (kinds != null && kinds.length <= ctx.maxCursors) return { name: "kinds", cursors: kinds.map(kind => rangeCursor(store.kc, kcPrefix(kind), since, until)) };

	// 7. Nothing to drive by: everything, by time.
	return { name: "time", cursors: [rangeCursor(store.ca, Buffer.alloc(0), since, until)] };
};

/**
 * Whether the reader may get an event: not hidden by a ban and, with `visibility` on,
 * private kinds only for their author or a recipient. Same rule as canReadEvent in the relay
 * controller, applied here so hidden events don't use up the limit.
 */
const isVisible = (ctx: QueryContext, event: Event): boolean => {
	if (ctx.hiddenPubkeys != null && ctx.hiddenPubkeys.has(event.pubkey)) return false;
	if (ctx.hiddenIds != null && ctx.hiddenIds.has(event.id)) return false;
	if (ctx.options.visibility != true || !PRIVATE_KINDS.has(event.kind)) return true;
	const authed = ctx.options.authed;
	if (!authed || authed.length == 0) return false;
	if (event.kind == 4 && authed.includes(event.pubkey)) return true;
	return event.tags.some(tag => tag[0] == "p" && authed.includes(tag[1]));
};

// Relays that share the store: an isolated one reads its own events, the rest don't get those.
const isOtherTenant = (ctx: QueryContext, tenantid: number): boolean =>
	(ctx.options.tenantid != undefined && tenantid != ctx.options.tenantid) || (ctx.excludeTenants != null && ctx.excludeTenants.has(tenantid));

// A reader who has not authenticated gets no private kind: known from the index entry,
// without opening the event.
const isAlwaysPrivate = (ctx: QueryContext, kind: number): boolean =>
	ctx.options.visibility == true && PRIVATE_KINDS.has(kind) && !(ctx.options.authed && ctx.options.authed.length > 0);

/**
 * Runs one filter: merges the cursors of its plan newest first and keeps what matches, up
 * to the limit. Events that share the created_at of the last one are all read before the
 * cut, so the lowest ids stay (NIP-01).
 */
const runFilter = (ctx: QueryContext, filter: Filter, limit: number): FilterRun => {

	const since = Number.isInteger(filter.since) ? Math.max(0, filter.since as number) : 0;
	const until = Number.isInteger(filter.until) ? Math.min(filter.until as number, U32_MAX) : U32_MAX;
	if (limit <= 0 || since > until) return { rows: [], more: false, complete: true, timedOut: false, bytes: 0, plan: "none", scanned: 0 };

	const plan = planFilter(ctx, filter, since, until);

	const { store, options, now } = ctx;
	const kinds = uniqueKinds(filter);
	const kindSet = kinds != null ? new Set(kinds) : null;
	const rows: { event: Event, json: string, seq: number }[] = [];
	const seen = new Set<number>();
	let scanned = 0;
	let more = false;
	let timedOut = false;
	let boundary = -1;
	let bytes = 0;
	// Read after the limit was full, only to know whether there is more.
	let beyond = 0;
	let unsettled = false;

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
			if (pastLimit && ++beyond > MORE_MAX_SCANNED) {
				unsettled = true;
				break;
			}

			// What the index entry already tells, before reading the event.
			if (iv != null) {
				if (isOtherTenant(ctx, iv.tenantid)) continue;
				if (kindSet != null && !kindSet.has(iv.kind)) continue;
				if (isAlwaysPrivate(ctx, iv.kind)) continue;
			}

			const record = store.ev.get(seqKey(seq));
			if (record == undefined) continue;
			const header = decodeRecordHeader(record);
			if (isOtherTenant(ctx, header.tenantid)) continue;
			// NIP-40
			if (header.expiration != 0 && header.expiration < now) continue;

			const json = getRecordJson(record);
			const event = JSON.parse(json) as Event;
			if (!matchFilter(filter, event)) continue;
			if (!isVisible(ctx, event)) continue;

			if (pastLimit) {
				more = true;
				break;
			}

			rows.push({ event, json, seq });
			if (rows.length == limit) boundary = ts;
			// Too heavy to go on: the client asks for the rest from here.
			bytes += json.length;
			if (bytes >= ctx.maxBytes && heap.length > 0) {
				more = true;
				break;
			}
		}
	} finally {
		for (const cursor of plan.cursors) cursor.close();
	}

	rows.sort(compareRows);
	if (rows.length > limit) {
		rows.length = limit;
		more = true;
	}

	return { rows, more, complete: !more && !timedOut && !unsettled, timedOut, bytes, plan: plan.name, scanned };
};

// Newest first; on the same created_at, lowest id first (NIP-01).
const compareRows = (a: { event: Event }, b: { event: Event }): number =>
	b.event.created_at - a.event.created_at || (a.event.id < b.event.id ? -1 : a.event.id > b.event.id ? 1 : 0);

/**
 * The search of a filter as it is matched: lower case, null when there is none.
 */
const getSearch = (filter: Filter): Search | null => parseSearch(filter.search);

/**
 * Runs a NIP-50 filter, over the text kinds when it names none. Finds the events with all the
 * words of the search (words.ts), in any order and the last one maybe half written. What has
 * no words to look for (a link, other kinds, a store whose words are not ready) is looked for
 * as it is written in the events the filter walks, newest first.
 * Stops at the time budget or after SEARCH_MAX_SCANNED events, and then the answer is not
 * complete. Best matches first: the ones with the whole text, and the earlier it appears.
 */
const runSearch = (ctx: QueryContext, filter: Filter, limit: number, search: Search): FilterRun => {

	const since = Number.isInteger(filter.since) ? Math.max(0, filter.since as number) : 0;
	const until = Number.isInteger(filter.until) ? Math.min(filter.until as number, U32_MAX) : U32_MAX;
	if (limit <= 0 || since > until) return { rows: [], more: false, complete: true, timedOut: false, bytes: 0, plan: "none", scanned: 0 };

	const walked: Filter = Array.isArray(filter.kinds) ? filter : { ...filter, kinds: SEARCH_DEFAULT_KINDS };
	const maxScanned = ctx.options.searchMaxScanned ?? SEARCH_MAX_SCANNED;
	const { store, options, now } = ctx;
	const kindSet = new Set(uniqueKinds(walked) as number[]);
	const asked = Array.from(kindSet).every(isWordKind) && areWordsReady(store) ? getSearchWords(search.text) : null;
	const words = asked != null ? findWords(store, asked) : null;
	if (words != null && words[0].count == 0) return { rows: [], more: false, complete: true, timedOut: false, bytes: 0, plan: "search(words)", scanned: 0 };
	// Some room over the limit, so the best matches are picked among more than the newest.
	const wanted = Math.max(Math.ceil(limit * 1.5), words != null ? SEARCH_MIN_RANKED : 0);
	// Looked for in the JSON as it is stored, and only what has it is parsed.
	const written = JSON.stringify(search.text).slice(1, -1);

	const isNarrow = Array.isArray(filter.ids) || Array.isArray(filter.authors) || Object.keys(filter).some(key => SINGLE_LETTER_TAG.test(key));
	const byWord = words != null && (!isNarrow || words[0].count < SEARCH_RARE_WORD);
	const plan: StorePlan = byWord ? { name: "words", cursors: words[0].prefixes.map(prefix => rangeCursor(store.wd as StoreDB, prefix, since, until)) } : planFilter(ctx, walked, since, until);
	const others = byWord ? words.slice(1) : words;
	const rows: { event: Event, json: string, seq: number, score: number }[] = [];
	const seen = new Set<number>();
	let steps = 0;
	let scanned = 0;
	let stopped = false;
	let timedOut = false;
	let bytes = 0;

	const heap = buildHeap(plan.cursors);
	try {
		while (heap.length > 0 && rows.length < wanted) {

			timedOut = steps++ % BUDGET_CHECK_EVERY == 0 && Date.now() > ctx.deadline;
			if (timedOut || scanned >= maxScanned || bytes >= ctx.maxBytes) {
				stopped = true;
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

			if (seen.has(seq)) continue;
			seen.add(seq);

			if (iv != null) {
				if (isOtherTenant(ctx, iv.tenantid)) continue;
				if (!kindSet.has(iv.kind)) continue;
				if (isAlwaysPrivate(ctx, iv.kind)) continue;
			}
			if (others != null && !hasWords(store, others, ts, seq)) continue;
			scanned++;

			const stored = store.ev.get(seqKey(seq));
			if (stored == undefined || (words == null && !getRecordJson(stored).toLowerCase().includes(written))) continue;
			const record = decodeRecord(stored);
			if (isOtherTenant(ctx, record.tenantid)) continue;
			if (record.expiration != 0 && record.expiration < now) continue;

			const event = JSON.parse(record.json) as Event;
			if (!isInLanguage(search, record.metadata)) continue;
			const score = words != null ? phraseScore(search, event.content) : searchScore(search, event.content, record.metadata);
			if (score < 0) continue;
			if (!matchFilter(walked, event)) continue;
			if (!isVisible(ctx, event)) continue;

			rows.push({ event, json: record.json, seq, score });
			bytes += record.json.length;
		}
		if (heap.length > 0 && !stopped) stopped = true;
	} finally {
		for (const cursor of plan.cursors) cursor.close();
	}

	rows.sort((a, b) => a.score - b.score || compareRows(a, b));
	const more = rows.length > limit;
	if (more) rows.length = limit;

	return { rows, more, complete: !more && !stopped, timedOut, bytes, plan: `search(${plan.name})`, scanned };
};

const getContext = (store: StoreEnv, options: StoreQueryOptions, started: number): QueryContext => ({
	store,
	options,
	now: options.now ?? Math.floor(started / 1000),
	deadline: started + (options.budgetMs ?? DEFAULT_BUDGET_MS),
	maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
	excludeTenants: options.excludeTenants && options.excludeTenants.length > 0 ? new Set(options.excludeTenants) : null,
	maxCursors: options.maxCursors ?? DEFAULT_MAX_CURSORS,
	hiddenPubkeys: options.hiddenPubkeys && options.hiddenPubkeys.length > 0 ? new Set(options.hiddenPubkeys) : null,
	hiddenIds: options.hiddenIds && options.hiddenIds.length > 0 ? new Set(options.hiddenIds) : null,
});

// What the relay still looks at before sending an event: who may read it and when it expires.
// The recipients of a private one are in its tags, so those go whole.
const lighten = (event: Event): Event => PRIVATE_KINDS.has(event.kind) ? event
	: { id: event.id, pubkey: event.pubkey, created_at: event.created_at, kind: event.kind, tags: event.tags.filter(tag => tag[0] == "expiration"), content: "", sig: "" };

// Order the filters of a REQ run in: what is known to be quick goes first.
const getFilterWeight = (filter: Filter): number => {
	if (getSearch(filter) != null) return 3;
	if (Array.isArray(filter.ids)) return 0;
	return Array.isArray(filter.authors) || Object.keys(filter).some(key => SINGLE_LETTER_TAG.test(key)) ? 1 : 2;
};

/**
 * Answers a REQ from the store.
 * @param store - The store (read-only is enough).
 * @param filters - NIP-01 filters, each with its own limit.
 * @param maxLimit - The relay's max_limit: cap of each filter. All of them together have
 * their own (options.maxTotal), and over it each filter keeps at least its share.
 * @param options - Tenant, time budget, cursor cap and what the reader may see.
 * @returns The events newest first, `more` when a limit left matching events out,
 * `complete` when there are none left, and the plan and work of each filter. A filter with
 * a search (NIP-50) is answered best match first, see runSearch.
 */
const queryEvents = (store: StoreEnv, filters: Filter[], maxLimit: number, options: StoreQueryOptions = {}): StoreQueryResult => {

	const started = Date.now();
	const result: StoreQueryResult = { status: "success", message: "", events: [], more: false, complete: true, timedOut: false, plans: [], scanned: 0, ms: 0 };
	const ctx = getContext(store, options, started);

	const searched = filters.some(filter => getSearch(filter) != null);
	const runs: FilterRun[] = [];

	try {
		// Time and bytes are shared out as they go: what a filter leaves is for the next ones,
		// and a heavy one can't leave the others without an answer.
		const end = ctx.deadline;
		let bytesLeft = ctx.maxBytes;
		const order = filters.map((_, index) => index).sort((a, b) => getFilterWeight(filters[a]) - getFilterWeight(filters[b]));
		for (const [position, index] of order.entries()) {
			const filter = filters[index];
			const waiting = filters.length - position;
			const now = Date.now();
			ctx.deadline = now + (end - now) / waiting;
			ctx.maxBytes = bytesLeft / waiting;
			const limit = Math.min(filter.limit != undefined ? filter.limit : maxLimit, maxLimit);
			const search = getSearch(filter);
			const run = search != null ? runSearch(ctx, filter, limit, search) : runFilter(ctx, filter, limit);
			runs[index] = run;
			bytesLeft -= run.bytes;
			result.scanned += run.scanned;
			if (run.more) result.more = true;
			if (run.timedOut) result.timedOut = true;
			if (!run.complete) result.complete = false;
		}
	} catch (error) {
		return { ...result, status: "error", message: `${error}`, events: [], more: false, complete: false, ms: Date.now() - started };
	}
	result.plans = runs.map(run => run.plan);

	const merged = new Map<number, { event: Event, json: string, seq: number }>();
	for (const run of runs) for (const row of run.rows) merged.set(row.seq, row);

	// A search answers best match first (NIP-50), so its order is kept.
	let rows = Array.from(merged.values());
	if (!searched) rows.sort(compareRows);
	const maxTotal = options.maxTotal ?? Math.max(maxLimit, Math.min(maxLimit * filters.length, MAX_TOTAL));
	if (rows.length > maxTotal) {
		const share = Math.floor(maxTotal / filters.length);
		const kept = new Set(runs.flatMap(run => run.rows.slice(0, share).map(row => row.seq)));
		for (const row of rows) {
			if (kept.size >= maxTotal) break;
			kept.add(row.seq);
		}
		rows = rows.filter(row => kept.has(row.seq));
		result.more = true;
	}
	result.events = rows.map(row => options.asText ? lighten(row.event) : row.event);
	if (options.asText) result.texts = rows.map(row => row.json);
	result.complete = result.complete && !result.more;
	result.ms = Date.now() - started;
	return result;
};

/**
 * The id, created_at and pubkey of every event a filter matches, without a limit: what COUNT
 * (NIP-45, with its HLL) and negentropy (NIP-77) work on. Read from the summaries of `ca`;
 * the event itself is only opened when the filter has a tag the plan does not guarantee.
 * Private kinds (4, 14, 1059), expired and hidden events are left out, as neither answer
 * may tell that they exist.
 * @param store - The store (read-only is enough).
 * @param filter - One NIP-01 filter; its limit is ignored.
 * @param maxRecords - Stops and reports `tooBig` past this many records.
 * @param options - Tenant, time budget, cursor cap and the hidden lists.
 * @returns The records in no particular order, `complete` false when the budget ran out.
 */
const collectRecords = (store: StoreEnv, filter: Filter, maxRecords: number, options: StoreQueryOptions = {}): StoreRecordsResult => {

	const started = Date.now();
	const result: StoreRecordsResult = { status: "success", message: "", records: [], tooBig: false, complete: true, timedOut: false, plan: "none", indexOnly: true, scanned: 0, ms: 0 };
	if (typeof filter.search == "string" && filter.search != "") return { ...result, status: "unsupported", message: "search", complete: false };

	const since = Number.isInteger(filter.since) ? Math.max(0, filter.since as number) : 0;
	const until = Number.isInteger(filter.until) ? Math.min(filter.until as number, U32_MAX) : U32_MAX;
	if (since > until) return result;

	const ctx = getContext(store, options, started);
	let plan: StorePlan | null = null;
	try {
		plan = planFilter(ctx, filter, since, until);
		result.plan = plan.name;
		const guaranteed = plan.tag;
		result.indexOnly = !Object.keys(filter).some(key => key.startsWith("#") && key != `#${guaranteed}`);

		const kinds = uniqueKinds(filter);
		const kindSet = kinds != null ? new Set(kinds) : null;
		const authorSet = Array.isArray(filter.authors) ? new Set(filter.authors) : null;
		const idSet = Array.isArray(filter.ids) ? new Set(filter.ids) : null;
		const seen = new Set<number>();

		// No merge needed: the order does not matter, so each cursor is walked to its end.
		for (const cursor of plan.cursors) {
			while (cursor.key != null) {
				if (result.scanned % BUDGET_CHECK_EVERY == 0 && Date.now() > ctx.deadline) {
					result.complete = false;
					result.timedOut = true;
					break;
				}
				const key = cursor.key;
				const ts = key.readUInt32BE(key.length - TS_SEQ_LENGTH);
				const seq = key.readUIntBE(key.length - 6, 6);
				const iv: StoreIv | null = cursor.value != null ? decodeIv(cursor.value) : null;
				cursor.advance();

				if (seen.has(seq)) continue;
				seen.add(seq);
				result.scanned++;

				if (iv != null) {
					if (isOtherTenant(ctx, iv.tenantid)) continue;
					if (kindSet != null && !kindSet.has(iv.kind)) continue;
					if (PRIVATE_KINDS.has(iv.kind)) continue;
				}

				const value = store.ca.get(caKey(ts, seq));
				if (value == undefined) continue;
				const summary = decodeSummary(value);
				if (isOtherTenant(ctx, summary.tenantid)) continue;
				if (kindSet != null && !kindSet.has(summary.kind)) continue;
				if (PRIVATE_KINDS.has(summary.kind)) continue;
				if (summary.expiration != 0 && summary.expiration < ctx.now) continue;
				if (authorSet != null && !authorSet.has(summary.pubkey)) continue;
				if (idSet != null && !idSet.has(summary.id)) continue;
				if (ctx.hiddenPubkeys != null && ctx.hiddenPubkeys.has(summary.pubkey)) continue;
				if (ctx.hiddenIds != null && ctx.hiddenIds.has(summary.id)) continue;

				if (!result.indexOnly) {
					const record = store.ev.get(seqKey(seq));
					if (record == undefined) continue;
					if (!matchFilter(filter, JSON.parse(getRecordJson(record)) as Event)) continue;
				}

				if (result.records.length >= maxRecords) {
					result.tooBig = true;
					result.complete = false;
					break;
				}
				result.records.push({ id: summary.id, created_at: ts, pubkey: summary.pubkey });
			}
			if (!result.complete) break;
		}
	} catch (error) {
		return { ...result, status: "error", message: `${error}`, records: [], complete: false, ms: Date.now() - started };
	} finally {
		if (plan != null) for (const cursor of plan.cursors) cursor.close();
	}

	result.ms = Date.now() - started;
	return result;
};

export { DEFAULT_MAX_CURSORS, DEFAULT_BUDGET_MS, getAuthorKinds, queryEvents, collectRecords };
export type { StoreCursor, StorePlan };
