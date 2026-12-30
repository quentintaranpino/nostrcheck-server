// What the web asks the relay LMDB store: the figures, charts and lists of the dashboard, the
// account area and the public pages. Everything is answered from the indexes there already are.
//
// Synchronous and meant for worker threads, like query.ts. No logger here (see env.ts).

import { Event, Filter } from "nostr-tools";

import { AccountSigns } from "../../../interfaces/doubts.js";
import { StoreDB, StoreEnv, StoreListItem, StoreListQuery, StoreListResult, StoreQueryOptions, StoreRecordHeader, StoreReportRow, StoreWebEvent } from "../../../interfaces/relaystore.js";
import { LAST_NOTES, namedKeys, newestOfEach, signsFrom } from "../../accountsigns.js";
import { META_SEQ, getStoreCount, readCounter } from "./env.js";
import { caKey, idKey, isHex64, kcKey, pkcKey, pkcPrefix, readTsSeq, reverseRange, seqKey } from "./keys.js";
import { queryEvents } from "./query.js";
import { FLAG_CHECKED, decodeIv, decodeRecord, decodeRecordHeader, getRecordJson } from "./record.js";

const CHECK_EVERY = 256;
// Records looked at together when searching for a moment, so one out of its place does not
// send the search the wrong way.
const WINDOW = 5;
// A search in the list reads the newest events for this long, and keeps this many matches.
const LIST_SEARCH_MS = 1500;
const LIST_MAX_MATCHES = 5000;

// Thrown when the time is over: a figure is whole or it is not given.
class OutOfTime extends Error {}

const createClock = (deadline: number): (() => void) => {
	let ticks = 0;
	return () => { if (ticks++ % CHECK_EVERY == 0 && Date.now() > deadline) throw new OutOfTime(); };
};

const seqOfKey = (key: Buffer): number => key.readUIntBE(key.length - 6, 6);

/** How many events a key has of each kind. */
const countKinds = (store: StoreEnv, deadline: number, pubkey: string): { kind: number, total: number }[] => {
	const tick = createClock(deadline);
	const totals = new Map<number, number>();
	const prefix = pkcPrefix(pubkey);
	for (const key of store.pkc.getKeys({ start: prefix, end: Buffer.concat([prefix, Buffer.alloc(12, 0xFF)]) })) {
		tick();
		const kind = key.readUInt16BE(32);
		totals.set(kind, (totals.get(kind) || 0) + 1);
	}
	return Array.from(totals, ([kind, total]) => ({ kind, total }));
};

/** created_at of the newest event each key has of some kinds, not after `until`. Keys without any are left out. */
const newestOf = (store: StoreEnv, deadline: number, pubkeys: string[], kinds: number[], until: number): [string, number][] => {
	const tick = createClock(deadline);
	const newest: [string, number][] = [];
	for (const pubkey of pubkeys) {
		if (!isHex64(pubkey)) continue;
		let last = 0;
		for (const kind of kinds) {
			tick();
			for (const key of store.pkc.getKeys({ ...reverseRange(pkcPrefix(pubkey, kind), 0, until), reverse: true, limit: 1 })) last = Math.max(last, readTsSeq(key).ts);
		}
		if (last > 0) newest.push([pubkey, last]);
	}
	return newest;
};

/** Events by the hour they were written, the 24 before `until`, oldest first. */
const countHours = (store: StoreEnv, deadline: number, until: number): number[] => {
	const tick = createClock(deadline);
	const hours: number[] = new Array(24).fill(0);
	for (const key of store.ca.getKeys({ start: caKey(until - 86400 + 1, 0), end: caKey(until + 1, 0) })) {
		tick();
		hours[23 - Math.floor((until - key.readUInt32BE(0)) / 3600)]++;
	}
	return hours;
};

/** Events written since a moment. */
const countSince = (store: StoreEnv, deadline: number, since: number): number => {
	const tick = createClock(deadline);
	let total = 0;
	for (const _key of store.ca.getKeys({ start: caKey(since, 0) })) {
		tick();
		total++;
	}
	return total;
};

/**
 * The first seq from which something holds, in a stretch where it stops being false once.
 * About twenty reads whatever the size.
 */
const findSeq = (store: StoreEnv, tick: () => void, from: number, end: number, holds: (header: StoreRecordHeader) => boolean): number => {
	let low = from;
	let high = end;
	while (high - low > WINDOW * 4) {
		tick();
		const middle = low + Math.floor((high - low) / 2);
		const near = Array.from(store.ev.getRange({ start: seqKey(middle), end: seqKey(high), limit: WINDOW }), ({ key, value }) => ({ seq: seqOfKey(key), holds: holds(decodeRecordHeader(value)) }));
		if (near.length > 0 && near.filter(entry => entry.holds).length * 2 <= near.length) low = middle;
		else if (near.length == 0 || near[0].holds) high = middle;
		else return near.find(entry => entry.holds)?.seq ?? high;
	}
	for (const { key, value } of store.ev.getRange({ start: seqKey(low), end: seqKey(high) })) if (holds(decodeRecordHeader(value))) return seqOfKey(key);
	return high;
};

/**
 * The stretches of seq written in the order the events arrived. An import writes the requests
 * to vanish and the deletions of all times first (import.ts), and then the rest.
 */
const getStretches = (store: StoreEnv, tick: () => void): [number, number][] => {
	const first = Array.from(store.ev.getKeys({ limit: 1 }))[0];
	if (first == undefined) return [];
	const start = first.readUIntBE(0, 6);
	const end = readCounter(store, META_SEQ) + 1;
	const split = findSeq(store, tick, start, end, header => header.kind != 5 && header.kind != 62);
	return split > start ? [[start, split], [split, end]] : [[start, end]];
};

/**
 * How many events arrived between moments. seq goes up by one with each event stored, so this
 * is a subtraction and nothing is counted; what was replaced or deleted since did arrive too.
 * @param times - Unix times, oldest first.
 * @returns One count per time: from it to the next one, and the last one up to now.
 */
const countReceived = (store: StoreEnv, deadline: number, times: number[]): number[] => {
	const tick = createClock(deadline);
	const counts: number[] = new Array(times.length).fill(0);
	for (const [start, end] of getStretches(store, tick)) {
		let from = start;
		const seqs = times.map(time => {
			from = findSeq(store, tick, from, end, header => header.received_at >= time);
			return from;
		});
		seqs.forEach((seq, i) => { counts[i] += (seqs[i + 1] ?? end) - seq; });
	}
	return counts;
};

/** When the last event arrived (0 without any), and how many since a moment. */
const lastReceived = (store: StoreEnv, deadline: number, since: number): { last: number, recent: number } => {
	const newest = Array.from(store.ev.getRange({ reverse: true, limit: 1 }))[0];
	if (newest == undefined) return { last: 0, recent: 0 };
	return { last: decodeRecordHeader(newest.value).received_at, recent: countReceived(store, deadline, [since])[0] };
};

const webEvent = (value: Buffer): StoreWebEvent => {
	const record = decodeRecord(value);
	const event = JSON.parse(record.json) as Event;
	return { event_id: event.id, pubkey: event.pubkey, kind: event.kind, created_at: event.created_at, content: event.content, tags: event.tags, received_at: record.received_at, checked: (record.flags & FLAG_CHECKED) != 0 };
};

const seqOfId = (store: StoreEnv, id: string): number | null => {
	const pointer = isHex64(id) ? store.id.get(idKey(id)) : undefined;
	return pointer == undefined ? null : pointer.readUIntBE(4, 6);
};

interface ListOrder {
	db: StoreDB;
	seqOf: (key: Buffer, value: Buffer) => number;
	// Where an event that is not in the store goes.
	place: (event: StoreListItem) => Buffer;
}

// The orders the list has: one per index, by its own column. `id` and `received_at` are the
// order of arrival.
const getListOrder = (store: StoreEnv, tick: () => void, sort: string): ListOrder | null => {
	if (sort == "" || sort == "id" || sort == "received_at") {
		return { db: store.ev, seqOf: seqOfKey, place: event => {
			const last = getStretches(store, tick).pop();
			const next = last ? findSeq(store, tick, last[0], last[1], header => header.received_at > event.received_at) : 1;
			// Between the last one that arrived before and the next.
			return Buffer.concat([seqKey(next - 1), Buffer.from([0])]);
		} };
	}
	if (sort == "created_at") return { db: store.ca, seqOf: seqOfKey, place: event => caKey(event.created_at, 0) };
	if (sort == "kind") return { db: store.kc, seqOf: seqOfKey, place: event => kcKey(event.kind, event.created_at, 0) };
	if (sort == "pubkey") return { db: store.pkc, seqOf: seqOfKey, place: event => pkcKey(event.pubkey, event.kind, event.created_at, 0) };
	if (sort == "event_id") return { db: store.id, seqOf: (_key, value) => value.readUIntBE(4, 6), place: event => idKey(event.event_id) };
	return null;
};

const isMatch = (event: StoreListItem & { content?: string }, search: string): boolean =>
	`${event.event_id}\n${event.pubkey}\n${event.kind}\n${event.content ?? ""}`.toLowerCase().includes(search);

const compareItems = (sort: string) => (a: StoreListItem & { seq: number }, b: StoreListItem & { seq: number }): number => {
	if (sort == "created_at") return a.created_at - b.created_at || a.seq - b.seq;
	if (sort == "kind") return a.kind - b.kind || a.created_at - b.created_at;
	if (sort == "pubkey") return (a.pubkey < b.pubkey ? -1 : a.pubkey > b.pubkey ? 1 : 0) || a.created_at - b.created_at;
	if (sort == "event_id") return a.event_id < b.event_id ? -1 : 1;
	return a.received_at - b.received_at || a.seq - b.seq;
};

/**
 * The matches of a search, best effort: an id or the key of an author is looked up, and
 * anything else is read for from the newest event back until the time is over.
 * @returns The matches, and how many events were read when it did not get to the end.
 */
const searchList = (store: StoreEnv, deadline: number, search: string, skipped: Set<number>): { found: (StoreListItem & { seq: number })[], searched: number } => {
	const found: (StoreListItem & { seq: number })[] = [];
	const add = (seq: number, value: Buffer): void => {
		const event = webEvent(value);
		found.push({ seq, event_id: event.event_id, pubkey: event.pubkey, kind: event.kind, created_at: event.created_at, received_at: event.received_at });
	};
	if (isHex64(search)) {
		const tick = createClock(deadline);
		const seqs = new Set<number>();
		const own = seqOfId(store, search);
		if (own != null) seqs.add(own);
		const prefix = pkcPrefix(search);
		for (const key of store.pkc.getKeys({ start: prefix, end: Buffer.concat([prefix, Buffer.alloc(12, 0xFF)]), limit: LIST_MAX_MATCHES })) seqs.add(seqOfKey(key));
		for (const seq of seqs) {
			tick();
			const value = skipped.has(seq) ? undefined : store.ev.get(seqKey(seq));
			if (value != undefined) add(seq, value);
		}
		if (seqs.size > 0) return { found, searched: 0 };
	}

	// Looked for in the JSON as it is stored, and only what has it is parsed.
	const written = JSON.stringify(search).slice(1, -1);
	const stop = Math.min(deadline, Date.now() + LIST_SEARCH_MS);
	let searched = 0;
	for (const { key, value } of store.ev.getRange({ reverse: true })) {
		if ((searched % 64 == 0 && Date.now() > stop) || found.length >= LIST_MAX_MATCHES) return { found, searched };
		searched++;
		const seq = seqOfKey(key);
		if (skipped.has(seq) || !getRecordJson(value).toLowerCase().includes(written)) continue;
		if (isMatch(webEvent(value), search)) add(seq, value);
	}
	return { found, searched: 0 };
};

/**
 * A page of the events table of the dashboard.
 * @param query.skip - Ids left out: the ones the database does not have yet.
 * @param query.extra - Events that are not in the store and belong in the list: the ones an
 * admin disabled. They come back in their place, with only their id.
 * @returns Null when the list can't be put in that order from an index.
 */
const listEvents = (store: StoreEnv, deadline: number, query: StoreListQuery): StoreListResult | null => {

	const tick = createClock(deadline);
	const order = getListOrder(store, tick, query.sort);
	if (order == null) return null;

	const skipped = new Set<number>();
	for (const id of [...query.skip, ...query.extra.map(event => event.event_id)]) {
		const seq = seqOfId(store, id);
		if (seq != null) skipped.add(seq);
	}
	const load = (seq: number): StoreWebEvent | null => {
		const value = store.ev.get(seqKey(seq));
		return value == undefined ? null : webEvent(value);
	};
	const all = getStoreCount(store) - skipped.size + query.extra.length;

	if (query.search != "") {
		const search = query.search.toLowerCase();
		const { found, searched } = searchList(store, deadline, search, skipped);
		const compare = compareItems(query.sort);
		const matches = [...found, ...query.extra.filter(event => isMatch(event, search)).map(event => ({ ...event, seq: 0 }))].sort((a, b) => query.desc ? compare(b, a) : compare(a, b));
		const rows = matches.slice(query.offset, query.offset + query.limit).map(item => item.seq == 0 ? { extra: item.event_id } : load(item.seq));
		return { rows: rows.filter(row => row != null), total: matches.length, all, searched };
	}

	// The last pages are read from the other end.
	const total = all;
	const backwards = query.offset > total / 2;
	const desc = backwards ? !query.desc : query.desc;
	const end = Math.min(total, query.offset + query.limit);
	const offset = backwards ? total - end : query.offset;
	const wanted = Math.max(0, end - query.offset);

	const extras = query.extra.map(event => ({ id: event.event_id, key: order.place(event) })).sort((a, b) => desc ? Buffer.compare(b.key, a.key) : Buffer.compare(a.key, b.key));
	const rows: StoreListResult["rows"] = [];
	let position = 0;
	const take = (item: number | string): void => {
		if (position++ < offset || rows.length >= wanted) return;
		const row = typeof item == "string" ? { extra: item } : load(item);
		if (row != null) rows.push(row);
	};
	// Keys are enough, but in `id` the seq is in the value.
	const entries: Iterable<{ key: Buffer, value: Buffer | null }> = order.db == store.id
		? store.id.getRange({ reverse: desc })
		: order.db.getKeys({ reverse: desc }).map(key => ({ key, value: null }));
	if (wanted > 0) for (const { key, value } of entries) {
		tick();
		while (extras.length > 0 && (desc ? Buffer.compare(extras[0].key, key) >= 0 : Buffer.compare(extras[0].key, key) <= 0)) take((extras.shift() as { id: string }).id);
		if (rows.length >= wanted) break;
		const seq = order.seqOf(key, value as Buffer);
		if (!skipped.has(seq)) take(seq);
		if (rows.length >= wanted) break;
	}
	for (const extra of extras) take(extra.id);
	return { rows: backwards ? rows.reverse() : rows, total, all, searched: 0 };
};

/**
 * The reports of files (kind 1984 with x tags), a row for each file they name, newest first.
 * @param skip - Ids left out: the ones the database does not have yet.
 */
const listReports = (store: StoreEnv, deadline: number, skip: string[]): StoreReportRow[] => {
	const tick = createClock(deadline);
	const seqs = new Set<number>();
	for (const { key, value } of store.tg.getRange({ start: Buffer.from("x"), end: Buffer.from("y") })) {
		tick();
		if (decodeIv(value).kind == 1984) seqs.add(seqOfKey(key));
	}
	const left = new Set(skip);
	const rows: StoreReportRow[] = [];
	for (const seq of Array.from(seqs).sort((a, b) => b - a)) {
		tick();
		const value = store.ev.get(seqKey(seq));
		if (value == undefined) continue;
		const event = webEvent(value);
		if (left.has(event.event_id)) continue;
		for (const tag of event.tags) {
			if (tag[0] != "x") continue;
			rows.push({ event_id: event.event_id, checked: event.checked, reporter: event.pubkey, content: event.content, created_at: event.created_at, blob_hash: tag[1] || "", report_type_extra: tag.length > 2 ? JSON.stringify(tag.slice(2)) : null });
		}
	}
	return rows.sort((a, b) => b.created_at - a.created_at);
};

/** The notes that have a text, among the newest ones there is time to read. */
const findNotes = (store: StoreEnv, deadline: number, text: string, limit: number, hidden: StoreQueryOptions): Event[] =>
	queryEvents(store, [{ kinds: [1], search: text, limit }], limit, { ...hidden, budgetMs: deadline - Date.now(), searchMaxScanned: Infinity }).events;

const askStore = (store: StoreEnv, deadline: number, filter: Filter, limit: number): Event[] => {
	const answer = queryEvents(store, [{ ...filter, limit }], limit, { budgetMs: Math.max(1, deadline - Date.now()) });
	if (answer.timedOut) throw new OutOfTime();
	return answer.events;
};

/** Who each of these keys follows. */
const followLists = (store: StoreEnv, deadline: number, keys: string[]): { key: string, follows: string[], at: number }[] =>
	newestOfEach(askStore(store, deadline, { kinds: [3], authors: keys }, keys.length * 2)).map(event => ({ key: event.pubkey, follows: namedKeys(event), at: event.created_at }));

const MAX_LISTS = 1000;
const REPORTS_DAYS = 365;

/** What others say of these keys, and how their last notes look (lib/doubtrules.ts). Reports count for a year. */
const accountSigns = (store: StoreEnv, deadline: number, keys: string[]): AccountSigns => {
	const since = Math.floor(Date.now() / 1000) - REPORTS_DAYS * 24 * 60 * 60;
	return signsFrom([
		...askStore(store, deadline, { kinds: [1984], "#p": keys, since }, MAX_LISTS),
		...askStore(store, deadline, { kinds: [10000], "#p": keys }, MAX_LISTS),
		...askStore(store, deadline, { kinds: [0], authors: keys }, keys.length * 2),
		...keys.flatMap(key => askStore(store, deadline, { kinds: [1], authors: [key] }, LAST_NOTES)),
	], keys);
};

// Read to find what people talk about: the newest ones of this many answers, and of the rest.
const TALK_READ = 4000;

// The note an event is about: the one it answers, or the last one it names.
const aboutOf = (event: Event): string => {
	const named = event.tags.filter(tag => tag[0] == "e" && tag[3] != "mention" && isHex64(tag[1] ?? ""));
	return (named.find(tag => tag[3] == "reply") || named.find(tag => tag[3] == "root") || named[named.length - 1])?.[1] ?? "";
};

/** The notes most people answered, shared, liked or zapped since a moment, their authors aside. The ones with more people go first. */
const talkedNotes = (store: StoreEnv, deadline: number, kinds: number[], since: number, limit: number, hidden: StoreQueryOptions): Event[] => {
	const ask = (filter: Filter, most: number): Event[] => {
		const answer = queryEvents(store, [{ ...filter, limit: most }], most, { ...hidden, budgetMs: Math.max(1, deadline - Date.now()) });
		if (answer.timedOut) throw new OutOfTime();
		return answer.events;
	};
	const until = Math.floor(Date.now() / 1000);
	const people = new Map<string, Set<string>>();
	const last = new Map<string, number>();
	for (const event of [...ask({ kinds: [6, 7, 1111, 9735], since, until }, TALK_READ), ...ask({ kinds: [1], since, until }, TALK_READ)]) {
		const id = aboutOf(event);
		if (id == "") continue;
		// A zap is signed by the wallet: who paid is in its tags.
		const who = event.kind == 9735 ? event.tags.find(tag => tag[0] == "P")?.[1] ?? event.id : event.pubkey;
		people.set(id, (people.get(id) ?? new Set()).add(who));
		last.set(id, Math.max(last.get(id) ?? 0, event.created_at));
	}
	const score = (event: Event): number => (people.get(event.id)?.size ?? 0) - (people.get(event.id)?.has(event.pubkey) ? 1 : 0);
	const wanted = [...people].sort((a, b) => b[1].size - a[1].size).slice(0, limit * 3).map(([id]) => id);
	if (wanted.length == 0) return [];
	return ask({ ids: wanted, kinds }, wanted.length).filter(event => score(event) > 0)
		.sort((a, b) => score(b) - score(a) || (last.get(b.id) ?? 0) - (last.get(a.id) ?? 0)).slice(0, limit);
};

const pageReads = { talkedNotes, followLists, accountSigns, countKinds, newestOf, countHours, countSince, countReceived, lastReceived, listEvents, listReports, findNotes };

type PageReads = typeof pageReads;
type PageRead = keyof PageReads;
type PageArgs<K extends PageRead> = PageReads[K] extends (store: StoreEnv, deadline: number, ...args: infer A) => unknown ? A : never;
type PageData<K extends PageRead> = ReturnType<PageReads[K]>;

export { OutOfTime, pageReads };
export type { PageArgs, PageData, PageRead };
