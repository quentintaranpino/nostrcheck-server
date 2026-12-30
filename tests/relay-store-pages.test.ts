import { afterEach, describe, expect, it } from "vitest";

import { MetadataEvent } from "../src/interfaces/relay.js";
import { StoreEnv, StoreListQuery, StoreWebEvent } from "../src/interfaces/relaystore.js";
import { OutOfTime, pageReads } from "../src/lib/relay/store/pages.js";
import { deleteStoredEvents, putEvents, setChecked } from "../src/lib/relay/store/write.js";
import { closeTempStores, createRandom, makeEvent, openTempStore, pick, randomHex } from "./relay-store-helpers.js";

const LATER = Date.now() + 1e9;
const DAY = 86400;
const T0 = 1700000000;

const put = (store: StoreEnv, events: MetadataEvent[], receivedAt: (i: number) => number = () => T0) =>
	putEvents(store, events, { scope: 0, enforce: false }, events.map((_, i) => ({ receivedAt: receivedAt(i) })));

const list = (store: StoreEnv, query: Partial<StoreListQuery>) => {
	const page = pageReads.listEvents(store, LATER, { sort: "", desc: true, offset: 0, limit: 50, search: "", skip: [], extra: [], ...query });
	return page && { ...page, ids: page.rows.map(row => "extra" in row ? row.extra : row.event_id) };
};

afterEach(closeTempStores);

describe("figures from the store", () => {
	it("counts the kinds of a key and finds when it last wrote", async () => {
		const store = openTempStore();
		const [a, b] = [randomHex(Math.random), randomHex(Math.random)];
		await put(store, [
			makeEvent({ pubkey: a, created_at: 100 }), makeEvent({ pubkey: a, created_at: 300 }), makeEvent({ pubkey: a, kind: 7, created_at: 200 }),
			makeEvent({ pubkey: a, kind: 65535, created_at: 250 }), makeEvent({ pubkey: b, created_at: 900 }),
		]);
		expect(pageReads.countKinds(store, LATER, a)).toEqual([{ kind: 1, total: 2 }, { kind: 7, total: 1 }, { kind: 65535, total: 1 }]);
		expect(pageReads.countKinds(store, LATER, randomHex(Math.random))).toEqual([]);
		expect(pageReads.newestOf(store, LATER, [a, b, randomHex(Math.random), "x"], [1, 7], 800)).toEqual([[a, 300]]);
		expect(pageReads.newestOf(store, LATER, [a, b], [7], 800)).toEqual([[a, 200]]);
	});

	it("finds the notes people talk about, by how many people", async () => {
		const store = openTempStore();
		const now = Math.floor(Date.now() / 1000);
		const [quiet, liked, talked, own, old] = Array.from({ length: 5 }, (_, i) => makeEvent({ kind: 1, created_at: now - 9000 - i, tags: [] }));
		const about = (id: string, kind: number, extra: object = {}): MetadataEvent => makeEvent({ kind, created_at: now - 60, tags: [["e", id]], ...extra });
		const banned = randomHex(Math.random);
		await put(store, [quiet, liked, talked, own, old, about(liked.id, 7), about(talked.id, 7), about(talked.id, 1), about(talked.id, 9735),
			about(own.id, 1, { pubkey: own.pubkey }), about(old.id, 7, { created_at: now - 90000 }), about(quiet.id, 7, { pubkey: banned })]);
		const hidden = { hiddenPubkeys: [banned], hiddenIds: [] };
		expect(pageReads.talkedNotes(store, LATER, [1], now - 86400, 10, hidden).map(note => note.id)).toEqual([talked.id, liked.id]);
		expect(pageReads.talkedNotes(store, LATER, [1], now - 86400, 1, hidden).map(note => note.id)).toEqual([talked.id]);
		expect(pageReads.talkedNotes(store, LATER, [30023], now - 86400, 10, hidden)).toEqual([]);
	});

	it("counts by the hour an event was written", async () => {
		const store = openTempStore();
		const until = T0 + DAY * 10;
		await put(store, [until, until - 3599, until - 3600, until - DAY + 1, until - DAY, until + 1].map(created_at => makeEvent({ created_at })));
		const hours = pageReads.countHours(store, LATER, until);
		expect(hours.length).toBe(24);
		expect([hours[23], hours[22], hours[0]]).toEqual([2, 1, 1]);
		expect(hours.reduce((sum, n) => sum + n, 0)).toBe(4);
		expect(pageReads.countSince(store, LATER, until - 3600)).toBe(4);
	});

	it("counts what arrived between moments without reading it, imported or not", async () => {
		const store = openTempStore();
		const random = createRandom(7);
		// As an import leaves them: deletions of all times first, then the rest, with a live
		// event in between now and then.
		const deletions = Array.from({ length: 300 }, (_, i) => T0 + i * 3000);
		const rest = Array.from({ length: 4000 }, (_, i) => T0 + i * 220);
		await put(store, deletions.map(() => makeEvent({ kind: 5 }, random)), i => deletions[i]);
		await put(store, rest.map(() => makeEvent({ kind: pick(random, [1, 7, 1059]) }, random)), i => i % 1000 == 500 ? T0 + DAY * 11 : rest[i]);
		const times = Array.from({ length: 10 }, (_, i) => T0 + i * DAY);
		const counts = pageReads.countReceived(store, LATER, times);
		expect(counts.reduce((sum, n) => sum + n, 0)).toBe(4300);
		counts.forEach((count, i) => {
			const end = times[i + 1] ?? Infinity;
			const real = [...deletions, ...rest].filter(at => at >= times[i] && at < end).length;
			expect(Math.abs(count - real)).toBeLessThanOrEqual(2);
		});
		expect(pageReads.lastReceived(store, LATER, times[9])).toEqual({ last: rest[3999], recent: counts[9] });
	});

	it("still counts what was replaced or deleted since, and finds its way over the holes", async () => {
		const store = openTempStore();
		const events = Array.from({ length: 1000 }, () => makeEvent());
		await put(store, events, i => T0 + i);
		await deleteStoredEvents(store, events.slice(100, 900).map(event => event.id));
		const counts = pageReads.countReceived(store, LATER, [T0, T0 + 50, T0 + 950]);
		expect(counts).toEqual([50, 900, 50]);
		const empty = openTempStore();
		expect(pageReads.countReceived(empty, LATER, [T0, T0 + 1])).toEqual([0, 0]);
		expect(pageReads.lastReceived(empty, LATER, T0)).toEqual({ last: 0, recent: 0 });
	});

	it("gives no half figure when the time is over", async () => {
		const store = openTempStore();
		await put(store, [makeEvent()]);
		expect(() => pageReads.countSince(store, 0, 0)).toThrow(OutOfTime);
	});
});

describe("the events list", () => {
	it("pages in every order it has, from both ends, like sorting everything", async () => {
		const store = openTempStore();
		const random = createRandom(3);
		const keys = Array.from({ length: 6 }, () => randomHex(random));
		const events = Array.from({ length: 200 }, (_, i) => makeEvent({ pubkey: pick(random, keys), kind: pick(random, [1, 6, 7, 9735]), created_at: T0 + Math.floor(random() * 1e6) + i }, random));
		await put(store, events, i => T0 + i);
		const orders: Record<string, (a: MetadataEvent, b: MetadataEvent) => number> = {
			"": (a, b) => events.indexOf(a) - events.indexOf(b),
			received_at: (a, b) => events.indexOf(a) - events.indexOf(b),
			created_at: (a, b) => a.created_at - b.created_at,
			kind: (a, b) => a.kind - b.kind || a.created_at - b.created_at,
			pubkey: (a, b) => (a.pubkey < b.pubkey ? -1 : a.pubkey > b.pubkey ? 1 : 0) || a.kind - b.kind || a.created_at - b.created_at,
			event_id: (a, b) => a.id < b.id ? -1 : 1,
		};
		for (const [sort, compare] of Object.entries(orders)) for (const desc of [true, false]) {
			const sorted = [...events].sort(compare).map(event => event.id);
			if (desc) sorted.reverse();
			for (const offset of [0, 45, 130, 190, 400]) {
				const page = list(store, { sort, desc, offset, limit: 20 });
				expect(page?.ids).toEqual(sorted.slice(offset, offset + 20));
				expect(page?.total).toBe(200);
			}
		}
		expect(list(store, { sort: "content" })).toBeNull();
	});

	it("leaves out what the database lacks and puts back what an admin disabled", async () => {
		const store = openTempStore();
		const events = Array.from({ length: 10 }, (_, i) => makeEvent({ created_at: T0 + i * 10 }));
		await put(store, events, i => T0 + i * 10);
		const ids = events.map(event => event.id).reverse();
		const off = { event_id: "f".repeat(64), pubkey: events[0].pubkey, kind: 1, created_at: T0 + 45, received_at: T0 + 45, content: "spam here" };
		const waiting = events[9].id;
		const wanted = [...ids.slice(1, 5), off.event_id, ...ids.slice(5)];
		for (const sort of ["", "created_at"]) {
			const page = list(store, { sort, skip: [waiting], extra: [off] });
			expect(page?.ids).toEqual(wanted);
			expect(page?.total).toBe(10);
			expect(list(store, { sort, skip: [waiting], extra: [off], offset: 3, limit: 3 })?.ids).toEqual(wanted.slice(3, 6));
			expect(list(store, { sort, skip: [waiting], extra: [off], offset: 7, limit: 9 })?.ids).toEqual(wanted.slice(7));
		}
		// Just disabled and still in the store: once.
		const twice = { ...off, event_id: events[4].id, created_at: events[4].created_at, received_at: T0 + 40 };
		expect(list(store, { extra: [twice] })?.ids).toEqual(ids);
		expect(list(store, { extra: [off], search: "SPAM" })?.ids).toEqual([off.event_id]);
		expect(list(openTempStore(), { extra: [off] })?.ids).toEqual([off.event_id]);
	});

	it("searches by id, by author and by text", async () => {
		const store = openTempStore();
		const author = randomHex(Math.random);
		const events = [makeEvent({ content: 'a "quoted" Word\nand more' }), makeEvent({ pubkey: author }), makeEvent({ pubkey: author, content: "word" }), makeEvent({ tags: [["t", "word"]] })];
		await put(store, events);
		expect(list(store, { search: events[0].id })?.ids).toEqual([events[0].id]);
		expect(list(store, { search: author.toUpperCase() })?.ids).toEqual([events[2].id, events[1].id]);
		expect(list(store, { search: "WORD" })).toMatchObject({ ids: [events[2].id, events[0].id], total: 2, all: 4, searched: 0 });
		expect(list(store, { search: '"quoted" word\nand', desc: false })?.ids).toEqual([events[0].id]);
		expect(list(store, { search: "nowhere" })).toMatchObject({ ids: [], total: 0, all: 4 });
	});

	it("carries the reviewed mark", async () => {
		const store = openTempStore();
		const event = makeEvent();
		await put(store, [event]);
		await setChecked(store, [event.id], true);
		expect((list(store, {})?.rows[0] as StoreWebEvent).checked).toBe(true);
	});
});

describe("the reports of files", () => {
	it("are the kind 1984 with x tags, a row for each", async () => {
		const store = openTempStore();
		const [one, two] = ["a".repeat(64), "b".repeat(64)];
		const report = makeEvent({ kind: 1984, created_at: T0, tags: [["x", one, "nudity"], ["x", two]], content: "look" });
		const newer = makeEvent({ kind: 1984, created_at: T0 + 5, tags: [["x", one, "illegal", "extra"]] });
		const waiting = makeEvent({ kind: 1984, tags: [["x", one]] });
		await put(store, [report, newer, waiting, makeEvent({ kind: 1063, tags: [["x", one]] }), makeEvent({ kind: 1984, tags: [["p", one]] })]);
		const rows = pageReads.listReports(store, LATER, [waiting.id]);
		expect(rows.map(row => [row.event_id, row.blob_hash, row.report_type_extra])).toEqual([
			[newer.id, one, '["illegal","extra"]'], [report.id, one, '["nudity"]'], [report.id, two, null],
		]);
		expect(rows[1]).toMatchObject({ checked: false, reporter: report.pubkey, content: "look", created_at: T0 });
	});
});
