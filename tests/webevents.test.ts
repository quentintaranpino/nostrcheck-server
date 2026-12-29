import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const db = vi.hoisted(() => ({ dbMultiSelect: vi.fn(), dbSelect: vi.fn(), connect: vi.fn() }));
vi.mock("../src/lib/database/core.js", () => db);
const store = vi.hoisted(() => ({ getRelayStore: vi.fn(() => null), isServingFromStore: vi.fn(() => true), isStoreOnly: vi.fn(() => false), queryRelayStore: vi.fn(), readRelayStore: vi.fn(), shadowCheckEvents: vi.fn(async () => true) }));
vi.mock("../src/lib/relay/store/shadow.js", () => store);
vi.mock("../src/lib/relay/database.js", () => ({ getEventRows: vi.fn(async () => new Map()) }));

import { bucketStarts, countEventsSince, countReceivedBy, listEvents, periodBefore, readNotes, readProfiles } from "../src/lib/relay/webevents.js";
import { bucketSeries } from "../src/client/lib/dash-format.js";
import { makeEvent } from "./relay-store-helpers.js";

beforeEach(() => { vi.clearAllMocks(); store.isServingFromStore.mockReturnValue(true); store.isStoreOnly.mockReturnValue(false); });

describe("where the web reads events", () => {
	it("is the store while it serves, and the database when it doesn't or can't answer", async () => {
		store.readRelayStore.mockResolvedValue(7);
		db.dbSelect.mockResolvedValue("9");
		expect(await countEventsSince(1)).toBe(7);
		expect(db.dbSelect).not.toHaveBeenCalled();
		store.readRelayStore.mockResolvedValue(null);
		expect(await countEventsSince(1)).toBe(9);
		store.readRelayStore.mockRejectedValue(new Error("no"));
		expect(await countEventsSince(1)).toBe(9);
		store.readRelayStore.mockClear();
		store.isServingFromStore.mockReturnValue(false);
		expect(await countEventsSince(1)).toBe(9);
		expect(store.readRelayStore).not.toHaveBeenCalled();
	});

	it("asks the store again when it is on its own", async () => {
		store.isStoreOnly.mockReturnValue(true);
		store.readRelayStore.mockResolvedValueOnce(null).mockResolvedValueOnce(7);
		expect(await countEventsSince(1)).toBe(7);
		expect(db.dbSelect).not.toHaveBeenCalled();
	});

	it("keeps a zero of the store as an answer", async () => {
		store.readRelayStore.mockResolvedValue(0);
		expect(await countEventsSince(1)).toBe(0);
		expect(db.dbSelect).not.toHaveBeenCalled();
	});

	it("takes the newest profile of each key", async () => {
		const [a, b] = ["a".repeat(64), "b".repeat(64)];
		store.queryRelayStore.mockResolvedValue({ status: "success", complete: true, events: [{ pubkey: a, content: "new" }, { pubkey: a, content: "old" }] });
		expect([...await readProfiles([a, b, a, "bad"])]).toEqual([[a, "new"]]);
		expect(store.queryRelayStore.mock.calls[0][0]).toEqual([{ kinds: [0], authors: [a, b] }]);
	});
});

describe("the periods of a chart", () => {
	const now = new Date(2027, 0, 5, 12);
	it("are named as the client looks for them", () => {
		for (const [bucket, days] of [["day", 32], ["week", 189], ["month", 775], ["year", 0]] as const) {
			const starts = bucketStarts(bucket, days, now);
			const series = bucketSeries(bucket, starts.map(start => ({ bucket: start.bucket, count: 1 })), now);
			expect(series.every(point => point.count == 1)).toBe(true);
			expect(starts.map(start => start.from)).toEqual([...starts.map(start => start.from)].sort((a, b) => a - b));
		}
		expect(bucketStarts("week", 189, now).slice(-2).map(start => start.bucket)).toEqual(["2026-53", "2027-01"]);
		expect(bucketStarts("day", 32, now)[0]).toEqual({ bucket: "2026-12-04", from: new Date(2026, 11, 4).getTime() / 1000 });
	});

	it("go up to this same moment of the one before", () => {
		const at = (bucket: Parameters<typeof periodBefore>[0], date: Date) => { const { from, until } = periodBefore(bucket, date); return [from, until]; };
		const mar31 = new Date(2027, 2, 31, 10, 20);
		expect(at("day", new Date(2027, 0, 1, 10, 20))).toEqual([new Date(2026, 11, 31), new Date(2026, 11, 31, 10, 20)]);
		expect(at("week", mar31)).toEqual([new Date(2027, 2, 22), new Date(2027, 2, 24, 10, 20)]);
		expect(at("month", mar31)).toEqual([new Date(2027, 1, 1), new Date(2027, 1, 28, 10, 20)]);
		expect(at("year", new Date(2028, 1, 29, 10, 20))).toEqual([new Date(2027, 0, 1), new Date(2027, 1, 28, 10, 20)]);
	});

	it("come newest first and without the empty ones", async () => {
		store.readRelayStore.mockImplementation(async (_read: string, [times]: [number[]]) => times.map((_, i) => i < times.length - 2 ? 0 : i));
		const rows = await countReceivedBy("day", 5, async () => []);
		expect(rows.map(row => row.count)).toEqual([5, 4]);
	});
});

describe("the pages of notes", () => {
	const page = (cursor: string | null) => readNotes([1], 0, cursor, 2, { hiddenPubkeys: [], hiddenIds: [] }, { where: "", params: [] });
	it("go on where the one before ended, ties included", async () => {
		const events = ["1", "2", "3", "4", "5"].map((c, i) => makeEvent({ id: c.repeat(64), created_at: i < 3 ? 500 : 400, tags: [["e", "x", "", "reply"], ["-"]] }));
		store.queryRelayStore.mockImplementation(async ([filter]: [{ until: number, limit: number }]) => {
			const found = events.filter(event => event.created_at <= filter.until);
			return { status: "success", events: found.slice(0, filter.limit), more: found.length > filter.limit, complete: found.length <= filter.limit };
		});
		const first = await page(null);
		expect(first.rows.map(row => row.event_id)).toEqual([events[0].id, events[1].id]);
		expect(first.rows[0]).toMatchObject({ id: first.next?.replace(/2{64}$/, "1".repeat(64)), tags: '[["e","x","[\\"\\",\\"reply\\"]"],["-","",""]]' });
		const seen = [...first.rows];
		for (let next = first.next, rounds = 0; next != null && rounds < 9; rounds++) {
			const more = await page(next);
			seen.push(...more.rows);
			next = more.next;
		}
		expect(seen.map(row => row.event_id)).toEqual(events.map(event => event.id));
	});

	it("that the database started go on in the database", async () => {
		db.dbMultiSelect.mockResolvedValue([{ id: 40 }, { id: 39 }]);
		expect((await page("41")).next).toBe("39");
		expect(store.queryRelayStore).not.toHaveBeenCalled();
		expect(db.dbMultiSelect.mock.calls[0][2]).toContain("AND id < ?");
	});
});

describe("the events table", () => {
	const query = { offset: 0, limit: 10, order: "desc", sort: "", search: "", filtered: false };
	it("gives each row its id in the database, and leaves out the ones without", async () => {
		const [known, unknown] = [makeEvent(), makeEvent()];
		const row = (event: typeof known) => ({ event_id: event.id, pubkey: event.pubkey, kind: 1, created_at: 5, received_at: 6, content: "hi", tags: [["t", "a"], ["-"]], checked: true });
		store.readRelayStore.mockResolvedValue({ rows: [row(known), row(unknown), { extra: "e".repeat(64) }], total: 3, all: 3, searched: 0 });
		db.dbMultiSelect.mockImplementation(async (_fields: string[], from: string, where: string) => {
			if (from == "auditlog") return [{ originid: "12" }];
			if (where.includes("active = 0")) return [{ id: 12, event_id: "e".repeat(64), pubkey: "p", kind: 7, content: "off", created_at: 1, received_at: 2, checked: 1, comments: null }];
			return [{ id: 11, event_id: known.id, comments: null, banned: 1 }, { id: 12, event_id: "e".repeat(64), comments: "why", banned: 0 }];
		});
		const page = await listEvents(query, async () => null);
		expect(page).toMatchObject({ total: 3, totalNotFiltered: 3, rows: [{ id: 11, active: 1, checked: 1, banned: 1, tags: "t : a, - : " }, { id: 12, active: 0, checked: 1, comments: "why", content: "off" }] });
		expect(page?.rows.length).toBe(2);
	});

	it("names by its own id an event without a row when the store is on its own", async () => {
		const event = makeEvent();
		store.isStoreOnly.mockReturnValue(true);
		store.readRelayStore.mockResolvedValue({ rows: [{ event_id: event.id, pubkey: event.pubkey, kind: 1, created_at: 5, received_at: 6, content: "hi", tags: [], checked: false }], total: 1, all: 1, searched: 0 });
		db.dbMultiSelect.mockResolvedValue([]);
		const page = await listEvents({ ...query, sort: "content" }, async () => null);
		expect(page).toMatchObject({ rows: [{ id: event.id, active: 1, checked: 0, banned: 0 }] });
		expect(store.readRelayStore.mock.calls[0][1][0].sort).toBe("");
	});

	it("goes to the database with filters", async () => {
		expect(await listEvents({ ...query, filtered: true }, async () => "db")).toBe("db");
	});
});
