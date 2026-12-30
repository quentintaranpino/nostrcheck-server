// The relay events the web shows: the dashboard, the account area and the public pages. While
// the relay answers from the LMDB store they are read from it, and from MySQL when it doesn't
// or when the store can't answer. That choice is made only here (see `read`). On its own, the
// store is the only one that knows: MySQL has just the rows of the events an admin touched.

import { Event, Filter } from "nostr-tools";

import { eventStore } from "../../interfaces/relay.js";
import { StoreListItem, StoreReportRow } from "../../interfaces/relaystore.js";
import { connect, dbMultiSelect, dbSelect } from "../database/core.js";
import { logger } from "../logger.js";
import { getEventRows, getEventsByIdDB, getEventStateDB, getVanishedUntil, isEventDeletedDB } from "./database.js";
import { getEventAddress } from "../nostr/NIP09.js";
import { getStoreCount, getStoreMark, setStoreMark } from "./store/env.js";
import { getRelayStore, isServingFromStore, isStoreOnly, queryRelayStore, readRelayStore, shadowCheckEvents } from "./store/shadow.js";
import { HEX64 } from "../../interfaces/nostr.js";

const CHECKED_MARK = "checked:synced";
const IDS_PER_QUERY = 500;
const DISABLED_MAX = 500;
const LIST_SORTS = ["", "id", "received_at", "created_at", "kind", "pubkey", "event_id"];
const NOTE_SEARCH_SECONDS = 2;
// Read behind the page every half an hour, for every registered key.
const NEWEST_BUDGET_MS = 30 * 1000;

// The bans of the relay and, for a public page, whose events it shows: only one tenant's when
// it is isolated, everybody's but the isolated ones otherwise.
interface Hidden { hiddenPubkeys: string[]; hiddenIds: string[]; tenantid?: number; excludeTenants?: number[] }

const marks = (list: unknown[]): string => list.map(() => "?").join(",");

const tenantWhere = (hidden: Hidden): { where: string, params: number[] } => {
	if (hidden.tenantid != undefined) return { where: " AND tenantid = ?", params: [hidden.tenantid] };
	const others = hidden.excludeTenants ?? [];
	return others.length > 0 ? { where: ` AND tenantid NOT IN (${marks(others)})`, params: others } : { where: "", params: [] };
};

const read = async <T>(fromStore: () => Promise<T | null>, fromDB: () => Promise<T>): Promise<T> => {
	// Busy for a moment: on its own there is nobody else to ask.
	for (let tries = isServingFromStore() ? isStoreOnly() ? 2 : 1 : 0; tries > 0; tries--) {
		try {
			const answer = await fromStore();
			if (answer != null) return answer;
		} catch (error) {
			logger.error(`webEvents - Error reading from the LMDB store${isStoreOnly() ? "" : ", trying the database"}: ${error}`);
		}
	}
	return fromDB();
};

/** How many events the relay has, null when only the database knows: counting them there takes a minute. */
const getEventsTotal = (): number | null => {
	const store = isServingFromStore() ? getRelayStore() : null;
	return store ? getStoreCount(store) : null;
};

/** How many events a key has of each kind. */
const countKeyEvents = (pubkey: string): Promise<{ kind: number, total: number }[]> => read(
	() => readRelayStore("countKinds", [pubkey]),
	async () => (await dbMultiSelect(["kind", "COUNT(*) AS total"], "events", "pubkey = ? AND active = '1' GROUP BY kind", [pubkey], false)).map(row => ({ kind: Number(row.kind), total: Number(row.total) })));

/** The content of the newest profile (kind 0) of some keys, by key. */
const readProfiles = async (pubkeys: string[]): Promise<Map<string, string>> => {
	const wanted = [...new Set(pubkeys.filter(pubkey => HEX64.test(pubkey)))].slice(0, 100);
	if (wanted.length == 0) return new Map();
	const rows = await read<{ pubkey: string, content: string }[]>(
		async () => {
			const answer = await queryRelayStore([{ kinds: [0], authors: wanted }], IDS_PER_QUERY);
			return answer?.status == "success" && answer.complete ? answer.events : null;
		},
		() => dbMultiSelect(["pubkey", "content"], "events", `kind = 0 AND active = 1 AND pubkey IN (${marks(wanted)}) ORDER BY created_at DESC`, wanted, false));
	const profiles = new Map<string, string>();
	for (const row of rows) if (!profiles.has(row.pubkey)) profiles.set(row.pubkey, String(row.content || ""));
	return profiles;
};

/** The tags with a name of the newest list of a kind a key has. Empty when it has none here. */
const readList = async (pubkey: string, kind: number, name: string): Promise<string[][]> => {
	const [list] = await read<{ tags: string[][] }[]>(
		async () => {
			const answer = await queryRelayStore([{ kinds: [kind], authors: [pubkey] }], 1);
			return answer?.status == "success" && answer.complete ? answer.events : null;
		},
		async () => {
			const [event] = await dbMultiSelect(["event_id"], "events", "pubkey = ? AND kind = ? AND active = 1 ORDER BY created_at DESC", [pubkey, kind], true);
			if (!event) return [];
			const rows = await dbMultiSelect(["tag_value", "extra_values"], "eventtags", "event_id = ? AND tag_name = ? ORDER BY position", [event.event_id, name], false);
			return [{ tags: rows.map(row => [name, String(row.tag_value), String(row.extra_values || "").replace(/[^a-z]/g, "")]) }];
		});
	return (list?.tags || []).filter(tag => tag[0] == name);
};

/** The relay list (kind 10002) of a key. */
const readRelayList = (pubkey: string): Promise<string[][]> => readList(pubkey, 10002, "r");

/** When each registered key last wrote something of some kinds. The ones that never did are left out. */
const readLastActivity = (kinds: number[], until: number): Promise<Map<string, number>> => read(
	async () => {
		const registered = await dbMultiSelect(["DISTINCT hex"], "registered", "active = '1'", [], false);
		const newest = await readRelayStore("newestOf", [registered.map(row => String(row.hex)), kinds, until], NEWEST_BUDGET_MS);
		return newest && new Map(newest);
	},
	async () => {
		const rows = await dbMultiSelect(["hex", `GREATEST(${kinds.map(kind => `IFNULL((SELECT MAX(e.created_at) FROM events e WHERE e.pubkey = registered.hex AND e.kind = ${Number(kind)} AND e.created_at <= ${Number(until)}), 0)`).join(", ")}) AS last`], "registered", "active = '1'", [], false);
		return new Map(rows.filter(row => Number(row.last) > 0).map(row => [String(row.hex), Number(row.last)]));
	});

/** Events by the hour they were written, the 24 before `until`, oldest first. */
const countEventHours = (until: number): Promise<number[]> => read(
	() => readRelayStore("countHours", [until]),
	async () => {
		const rows = await dbMultiSelect(["FLOOR((? - created_at) / 3600) AS ago", "COUNT(*) AS events"], "events", "created_at > ? AND created_at <= ? GROUP BY ago", [until, until - 86400, until], false);
		const hours = new Array(24).fill(0);
		for (const row of rows) if (Number(row.ago) < 24) hours[23 - Number(row.ago)] = Number(row.events);
		return hours;
	});

/** Events written since a moment. */
const countEventsSince = (since: number): Promise<number> => read(
	() => readRelayStore("countSince", [since]),
	async () => Number(await dbSelect("SELECT COUNT(*) AS c FROM events WHERE created_at >= ?", "c", [since.toString()]) || 0));

/** When the last event arrived (0 without any), and how many since a moment. */
const readLastReceived = (since: number): Promise<{ last: number, recent: number }> => read(
	() => readRelayStore("lastReceived", [since]),
	async () => {
		const last = Number(await dbSelect("SELECT MAX(received_at) AS at FROM events", "at", [])) || 0;
		if (last == 0) return { last, recent: 0 };
		return { last, recent: Number(await dbSelect("SELECT COUNT(*) AS n FROM events WHERE received_at >= ?", "n", [String(since)])) || 0 };
	});

type Bucket = "day" | "week" | "month" | "year";

const two = (n: number): string => String(n).padStart(2, "0");
const bucketKey = (bucket: Bucket, date: Date): string => {
	const month = `${date.getFullYear()}-${two(date.getMonth() + 1)}`;
	if (bucket == "year") return String(date.getFullYear());
	if (bucket == "month") return month;
	if (bucket == "day") return `${month}-${two(date.getDate())}`;
	// ISO 8601: a week belongs to the year of its Thursday.
	const thursday = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate() + 3 - (date.getDay() + 6) % 7));
	return `${thursday.getUTCFullYear()}-${two(Math.ceil(((thursday.getTime() - Date.UTC(thursday.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7))}`;
};

/**
 * Where each day, week, month or year starts, written as DATE_FORMAT does in lib/admin.ts.
 * @param days - How far back, 0 for all the years Nostr has.
 * @returns Oldest first. The first one starts on the first day counted, not on its own.
 */
const bucketStarts = (bucket: Bucket, days: number, now: Date): { bucket: string, from: number }[] => {
	const starts: { bucket: string, from: number }[] = [];
	const day = days > 0 ? new Date(now.getFullYear(), now.getMonth(), now.getDate() - days) : new Date(2020, 0, 1);
	for (; day <= now; day.setDate(day.getDate() + 1)) {
		const key = bucketKey(bucket, day);
		if (starts[starts.length - 1]?.bucket != key) starts.push({ bucket: key, from: Math.floor(day.getTime() / 1000) });
	}
	return starts;
};

/** The day, week, month or year before this one, from its start to this same moment of it. */
const periodBefore = (bucket: Bucket, now: Date): { from: Date, until: Date } => {
	const [year, month, date] = [now.getFullYear(), now.getMonth(), now.getDate()];
	const at = (y: number, m: number, d: number): Date => new Date(y, m, d, now.getHours(), now.getMinutes(), now.getSeconds());
	const last = (y: number, m: number): number => new Date(y, m + 1, 0).getDate();
	if (bucket == "day") return { from: new Date(year, month, date - 1), until: at(year, month, date - 1) };
	if (bucket == "week") return { from: new Date(year, month, date - (now.getDay() + 6) % 7 - 7), until: at(year, month, date - 7) };
	// The 31st is compared with the end of a shorter month.
	if (bucket == "month") return { from: new Date(year, month - 1, 1), until: at(year, month - 1, Math.min(date, last(year, month - 1))) };
	return { from: new Date(year - 1, 0, 1), until: at(year - 1, month, Math.min(date, last(year - 1, month))) };
};

/** Events that arrived between two moments. */
const countReceivedBetween = (from: number, until: number, fromDB: () => Promise<number | null>): Promise<number | null> => read(
	async () => (await readRelayStore("countReceived", [[from, until]]))?.[0] ?? null, fromDB);

/** Events by the day, week, month or year they arrived, newest first, without the empty ones. */
const countReceivedBy = (bucket: Bucket, days: number, fromDB: () => Promise<{ bucket: string, count: number }[]>): Promise<{ bucket: string, count: number }[]> => read(
	async () => {
		const starts = bucketStarts(bucket, days, new Date());
		const counts = await readRelayStore("countReceived", [starts.map(start => start.from)]);
		return counts && starts.map((start, i) => ({ bucket: start.bucket, count: counts[i] })).filter(row => row.count > 0).reverse();
	}, fromDB);

interface NotesPage { rows: Record<string, unknown>[]; next: string | null }

// Where a page of notes goes on: created_at and id in the store, the row in the database.
const readCursor = (cursor: string | null): { ts: number, id: string } | null => {
	const [, ts, id] = /^(\d{1,10})-([a-f0-9]{64})$/.exec(cursor || "") || [];
	return ts ? { ts: Number(ts), id } : null;
};

// As a row of the database, with its tags as text.
const noteRow = (event: Event): Record<string, unknown> => ({
	id: `${event.created_at}-${event.id}`, event_id: event.id, pubkey: event.pubkey, created_at: event.created_at, content: event.content, kind: event.kind,
	tags: JSON.stringify(event.tags.map(tag => [tag[0], tag[1] ?? "", tag.length > 2 ? JSON.stringify(tag.slice(2)) : ""])),
});

/** The notes people talk about since a moment, the ones with more people first. Only the store knows. */
const readTalkedNotes = (kinds: number[], since: number, limit: number, hidden: Hidden): Promise<Record<string, unknown>[]> => read<Record<string, unknown>[]>(
	async () => (await readRelayStore("talkedNotes", [kinds, since, limit, hidden], NEWEST_BUDGET_MS))?.map(noteRow) ?? null,
	async () => []);

/**
 * A page of the notes of the relay, newest first, each with its tags as text.
 * @param cursor - `next` of the page before, or the id of its last note. Null for the first one.
 * @param hidden - The bans of the relay.
 * @param bannedWhere - The same for the database.
 */
const readNotes = async (kinds: number[], since: number, cursor: string | null, limit: number, hidden: Hidden, bannedWhere: { where: string, params: string[] }): Promise<NotesPage> => {
	const from = readCursor(cursor);
	const row = Number(cursor) > 0 ? Number(cursor) : 0;
	const tenants = tenantWhere(hidden);
	const fromDB = async (): Promise<NotesPage> => {
		// Tags live in a separate table. Bringing them inline as a JSON string lets the event
		// modal draw its chips without another request per click.
		const tags = "COALESCE((SELECT JSON_ARRAYAGG(JSON_ARRAY(tag_name, COALESCE(full_value, tag_value, ''), COALESCE(extra_values, ''))) FROM eventtags WHERE event_id = events.event_id), '[]') AS tags";
		const rows = await dbMultiSelect(["id", "event_id", "pubkey", "created_at", "content", "kind", tags], "events",
			`active = ? AND kind IN (${marks(kinds)}) AND created_at >= ?${bannedWhere.where}${tenants.where}${row > 0 ? " AND id < ?" : ""}${from ? " AND created_at < ?" : ""}`,
			["1", ...kinds.map(String), since, ...bannedWhere.params, ...tenants.params, ...(row > 0 ? [row] : []), ...(from ? [from.ts] : [])], false, `ORDER BY id DESC LIMIT ${limit}`);
		return { rows, next: rows.length < limit ? null : String(rows[rows.length - 1].id) };
	};
	// A page the database started goes on there.
	if (row > 0) return fromDB();
	return read(async () => {
		// One more than asked: the note the cursor names comes back too.
		const answer = await queryRelayStore([{ kinds, since, until: from ? from.ts : Math.floor(Date.now() / 1000), limit: limit + 1 }], limit + 1, hidden);
		if (answer?.status != "success" || (!answer.complete && !answer.more)) return null;
		const left = answer.events.filter(event => !from || event.created_at < from.ts || event.id > from.id);
		const rows = left.slice(0, limit).map(noteRow);
		const more = answer.more || left.length > limit;
		// Nothing new but a whole page written in the same second: on with the second before.
		if (rows.length == 0 && more && from) return { rows, next: `${from.ts - 1}-${"0".repeat(64)}` };
		return { rows, next: more && rows.length > 0 ? String(rows[rows.length - 1].id) : null };
	}, fromDB);
};

/** The newest notes with a text. In a couple of seconds at most, so an old one may not show up. */
const findNotes = (text: string, limit: number, hidden: Hidden, bannedWhere: { where: string, params: string[] }): Promise<Record<string, unknown>[]> => read<Record<string, unknown>[]>(
	async () => {
		const events = await readRelayStore("findNotes", [text, limit, hidden], NOTE_SEARCH_SECONDS * 1000);
		// "language:en" and the like are an order for the relay, not a text.
		return events && events.filter(event => event.content.toLowerCase().includes(text.toLowerCase())).sort((a, b) => b.created_at - a.created_at)
			.map(event => ({ event_id: event.id, pubkey: event.pubkey, created_at: event.created_at, content: event.content }));
	},
	async () => {
		const pool = await connect("findNotes", "relay");
		const tenants = tenantWhere(hidden);
		const [rows] = await pool.execute(`SET STATEMENT max_statement_time = ${NOTE_SEARCH_SECONDS} FOR SELECT event_id, pubkey, created_at, content FROM events e WHERE active = 1 AND kind = '1' AND content LIKE ?${bannedWhere.where}${tenants.where} AND NOT EXISTS (SELECT 1 FROM eventtags t WHERE t.event_id = e.event_id AND t.tag_name = 'expiration' AND CAST(t.tag_value AS UNSIGNED) < UNIX_TIMESTAMP()) ORDER BY id DESC LIMIT ${Number(limit)}`,
			[`%${text.replace(/[%_]/g, c => "\\" + c)}%`, ...bannedWhere.params, ...tenants.params]);
		return rows as Record<string, unknown>[];
	});

/**
 * One event of the relay, for its own page.
 * @param filter - Its id, or the kind, author and d tag of an address: then the newest.
 */
const readEvent = async (filter: Filter, hidden: Hidden): Promise<Event | null> => (await read<Event[]>(
	async () => {
		const answer = await queryRelayStore([{ ...filter, limit: 1 }], 1, hidden);
		return answer?.status == "success" ? answer.events : null;
	},
	async () => {
		const ids = filter.ids ?? (await dbMultiSelect(["event_id"], "events", "kind = ? AND pubkey = ? AND active = 1 AND EXISTS (SELECT 1 FROM eventtags t WHERE t.event_id = events.event_id AND t.tag_name = 'd' AND t.tag_value = ?) ORDER BY created_at DESC",
			[filter.kinds?.[0] ?? -1, filter.authors?.[0] ?? "", filter["#d"]?.[0] ?? ""], true)).map(row => String(row.event_id));
		return (await getEventsByIdDB(ids, hidden.tenantid)).filter(event => !hidden.excludeTenants?.includes(event.tenantid));
	}))[0] ?? null;

/** Whether an event found elsewhere was taken off this relay: by an admin, or by its author, who deleted it or left. */
const isWithdrawn = async (event: Event): Promise<boolean> => {
	if (await getEventStateDB(event.id) == "inactive" || await getVanishedUntil(event.pubkey) >= event.created_at) return true;
	const address = getEventAddress(event);
	const deletions: Filter[] = [{ kinds: [5], authors: [event.pubkey], "#e": [event.id], limit: 1 }];
	if (address != null) deletions.push({ kinds: [5], authors: [event.pubkey], "#a": [address], since: event.created_at, limit: 1 });
	return read<boolean>(
		async () => {
			const answer = await queryRelayStore(deletions, 1);
			return answer?.status == "success" ? answer.events.length > 0 : null;
		},
		() => isEventDeletedDB(event as Parameters<typeof isEventDeletedDB>[0]));
};

/** The notes of a conversation, by the ids and the e tags of some filters. */
const readConversation = (filters: Filter[], limit: number, hidden: Hidden): Promise<Event[]> => read<Event[]>(
	async () => {
		const answer = await queryRelayStore(filters, limit, hidden);
		return answer?.status == "success" ? answer.events : null;
	},
	async () => {
		const linked = [...new Set(filters.flatMap(filter => [...(filter["#e"] ?? []), ...(filter["#E"] ?? [])]))];
		const answers = linked.length == 0 ? [] : await dbMultiSelect(["DISTINCT event_id"], "eventtags", `tag_name IN ('e', 'E') AND tag_value IN (${marks(linked)}) LIMIT ${limit}`, linked, false);
		const ids = [...new Set([...filters.flatMap(filter => filter.ids ?? []), ...answers.map(row => String(row.event_id))])];
		const kinds = new Set(filters.flatMap(filter => filter.kinds ?? []));
		return (await getEventsByIdDB(ids, hidden.tenantid)).filter(event => !hidden.excludeTenants?.includes(event.tenantid) && (kinds.has(event.kind) || filters.some(filter => filter.ids?.includes(event.id))));
	});

/** Which of some events found elsewhere were taken off this relay, as isWithdrawn for one. */
const readWithdrawn = async (events: Event[]): Promise<Set<string>> => {
	if (events.length == 0) return new Set();
	const ids = events.map(event => event.id);
	const authors = [...new Set(events.map(event => event.pubkey))];
	const [off, left, deleted] = await Promise.all([
		dbMultiSelect(["event_id"], "events", `active = 0 AND event_id IN (${marks(ids)})`, ids, false),
		Promise.all(authors.map(async pubkey => [pubkey, await getVanishedUntil(pubkey)] as const)),
		read<{ id: string, by: string }[]>(
			async () => {
				const answer = await queryRelayStore([{ kinds: [5], "#e": ids }], IDS_PER_QUERY);
				return answer?.status == "success" ? answer.events.flatMap(event => event.tags.filter(tag => tag[0] == "e").map(tag => ({ id: tag[1], by: event.pubkey }))) : null;
			},
			async () => (await dbMultiSelect(["t.tag_value AS id", "e.pubkey AS pubkey"], "eventtags t JOIN events e ON e.event_id = t.event_id", `e.kind = 5 AND t.tag_name = 'e' AND t.tag_value IN (${marks(ids)})`, ids, false))
				.map(row => ({ id: String(row.id), by: String(row.pubkey) }))),
	]);
	const gone = new Set(off.map(row => String(row.event_id)));
	const until = new Map(left);
	const own = new Set(deleted.map(row => `${row.id} ${row.by}`));
	for (const event of events) if ((until.get(event.pubkey) ?? 0) >= event.created_at || own.has(`${event.id} ${event.pubkey}`)) gone.add(event.id);
	return gone;
};

// ── Lists of the admin ──────────────────────────────────────
//
// The actions on a row, the bans and the audit log name an event by its row in MySQL, so the
// rows read from the store take that id from there, and the ones it doesn't have yet wait. With
// the store on its own most have none, and go by the id of the event.

const waitingIds = (): string[] => [...(eventStore.pending?.keys() ?? []), ...(eventStore.pendingArchive?.keys() ?? [])];

const rowsOf = async (eventIds: string[], fields: string[] = []): Promise<Map<string, Record<string, unknown>>> => {
	const rows = new Map<string, Record<string, unknown>>();
	for (let i = 0; i < eventIds.length; i += IDS_PER_QUERY) {
		const part = eventIds.slice(i, i + IDS_PER_QUERY);
		for (const row of await dbMultiSelect(["id", "event_id", ...fields], "events", `event_id IN (${marks(part)})`, part, false)) rows.set(String(row.event_id), row);
	}
	return rows;
};

// Older versions only wrote the "reviewed" mark in MySQL, also after the import: brought once.
let checkedSync: Promise<void> | null = null;
const syncChecked = (): Promise<void> => {
	const store = getRelayStore();
	if (!store || getStoreMark(store, CHECKED_MARK) != null) return Promise.resolve();
	checkedSync ??= (async () => {
		const pool = await connect("syncChecked", "relay");
		let last = 0;
		while (true) {
			const [found] = await pool.query("SELECT id, event_id FROM events WHERE active = 1 AND checked = 1 AND id > ? ORDER BY id LIMIT 1000", [last]);
			const rows = found as { id: number, event_id: string }[];
			if (!await shadowCheckEvents(rows.map(row => row.event_id), true)) throw new Error("the store did not take them");
			if (rows.length < 1000) break;
			last = rows[rows.length - 1].id;
		}
		await setStoreMark(store, CHECKED_MARK, new Date().toISOString());
	})().catch(error => { logger.error(`syncChecked - Error: ${error}`); }).finally(() => { checkedSync = null; });
	return checkedSync;
};

/**
 * Follows in the store the "reviewed" mark of some events, already changed in MySQL.
 * @param rowIds - events.id of the rows changed.
 */
const applyEventsChecked = async (rowIds: number[], checked: boolean): Promise<void> => {
	if (rowIds.length == 0 || !getRelayStore()) return;
	const rows = await dbMultiSelect(["event_id"], "events", `id IN (${marks(rowIds)})`, rowIds, false);
	if (!await shadowCheckEvents(rows.map(row => String(row.event_id)), checked)) logger.error(`applyEventsChecked - The LMDB store did not take the change of ${rowIds.length} events`);
};

// The events an admin disabled are not in the store, and the list is where they are enabled again.
const readDisabled = async (): Promise<(StoreListItem & Record<string, unknown>)[]> => {
	const changed = await dbMultiSelect(["originid"], "auditlog", "origintable = 'events' AND eventtype = 'deactivated' GROUP BY originid ORDER BY MAX(id) DESC", [], false, `LIMIT ${DISABLED_MAX}`);
	const ids = changed.map(row => Number(row.originid)).filter(id => id > 0);
	if (ids.length == 0) return [];
	const rows = await dbMultiSelect(["id", "event_id", "pubkey", "kind", "content", "created_at", "received_at", "checked", "comments", TAGS], "events", `id IN (${marks(ids)}) AND active = 0`, ids, false);
	return rows.map(row => ({ ...row, event_id: String(row.event_id), pubkey: String(row.pubkey), kind: Number(row.kind), created_at: Number(row.created_at), received_at: Number(row.received_at), content: String(row.content || "") }));
};

const TAGS = "(SELECT COALESCE(GROUP_CONCAT(CONCAT(eventtags.tag_name, ' : ', eventtags.tag_value) SEPARATOR ', '), '') FROM eventtags WHERE eventtags.event_id = events.event_id) as tags";
const BANNED = "CASE WHEN EXISTS (SELECT 1 FROM banned WHERE banned.originid = CAST(events.id AS CHAR) AND banned.origintable = 'events' and banned.active = '1') THEN 1 ELSE 0 END as banned";

interface EventsList { total: number; totalNotFiltered: number; rows: Record<string, unknown>[]; searched?: number }

/**
 * A page of the events table of the dashboard, with the columns of moduleDataSelectFields.
 * @param query.filtered - It has filters of its own: only the database does those. With the
 * store on its own, among the events an admin touched.
 * @param fromDB - The same page from the database.
 */
const listEvents = <T>(query: { offset: number, limit: number, order: string, sort: string, search: string, filtered: boolean }, fromDB: () => Promise<T>): Promise<T | EventsList> => read<T | EventsList>(
	async () => {
		if (query.filtered) return null;
		await syncChecked();
		// The audit log names events by their row.
		const named = /^\d{6,}$/.test(query.search) ? await dbMultiSelect(["event_id"], "events", "id = ?", [query.search], true) : [];
		const disabled = await readDisabled();
		// An order no index has: the database, when it has the events.
		const sort = isStoreOnly() && !LIST_SORTS.includes(query.sort) ? "" : query.sort;
		const page = await readRelayStore("listEvents", [{
			sort, desc: query.order.toUpperCase() != "ASC", offset: Math.max(0, Math.floor(query.offset) || 0), limit: Math.max(0, Math.floor(query.limit) || 0),
			search: named.length > 0 ? String(named[0].event_id) : query.search, skip: waitingIds(),
			extra: disabled.map(({ event_id, pubkey, kind, created_at, received_at, content }) => ({ event_id, pubkey, kind, created_at, received_at, content })),
		}]);
		if (page == null) return null;
		const rows = await rowsOf(page.rows.map(row => "extra" in row ? row.extra : row.event_id), ["comments", BANNED]);
		return {
			total: page.total, totalNotFiltered: page.all, ...(page.searched > 0 ? { searched: page.searched } : {}),
			rows: page.rows.flatMap(row => {
				const id = "extra" in row ? row.extra : row.event_id;
				const known = rows.get(id);
				if (!known && !isStoreOnly()) return [];
				if ("extra" in row) return [{ ...disabled.find(event => event.event_id == id), ...known, active: 0 }];
				return [{ id, comments: "", banned: 0, ...row, ...known, active: 1, checked: row.checked ? 1 : 0, tags: row.tags.map(tag => `${tag[0]} : ${tag[1] ?? ""}`).join(", ") }];
			}),
		};
	}, fromDB);

type ReportRow = Omit<StoreReportRow, "checked"> & { id: number, checked: number, active: number };

/** The reports of files, a row for each file they name, newest first. */
const readReports = (): Promise<ReportRow[]> => read(
	async () => {
		await syncChecked();
		const reports = await readRelayStore("listReports", [waitingIds()]);
		if (reports == null) return null;
		const rows = await getEventRows(reports.map(report => report.event_id));
		return reports.flatMap(report => {
			const id = rows.get(report.event_id);
			return id ? [{ ...report, id, active: 1, checked: report.checked ? 1 : 0 }] : [];
		});
	},
	async () => (await dbMultiSelect(
		["events.id", "events.event_id", "events.active", "events.checked", "events.pubkey AS reporter", "events.content", "events.created_at", "eventtags.tag_value AS blob_hash", "eventtags.extra_values AS report_type_extra"],
		"events INNER JOIN eventtags ON eventtags.event_id = events.event_id AND eventtags.tag_name = 'x'",
		"events.kind = 1984 ORDER BY events.created_at DESC", [], false)).map(row => ({ ...row, id: Number(row.id), active: Number(row.active), checked: Number(row.checked), created_at: Number(row.created_at) }) as ReportRow));

export { applyEventsChecked, bucketStarts, countEventHours, countEventsSince, countKeyEvents, countReceivedBetween, countReceivedBy, findNotes, getEventsTotal, isWithdrawn, listEvents, periodBefore, readConversation, readEvent, readLastActivity, readLastReceived, readNotes, readList, readProfiles, readRelayList, readReports, readTalkedNotes, readWithdrawn };
export type { Bucket, ReportRow };
