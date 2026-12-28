import { describe, it, expect, beforeEach, vi } from "vitest";

// The MySQL side of the relay against a stand-in pool: `answer` decides what each query gets.
type Answer = (sql: string, params: unknown[]) => unknown;
const db: { answer: Answer, queries: { sql: string, params: unknown[] }[] } = vi.hoisted(() => ({ answer: () => [], queries: [] }));
const settings: { [key: string]: unknown } = { "relay.memoryDays": 90 };

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../src/lib/diagnostics.js", () => ({ registerGauge: vi.fn() }));
vi.mock("../src/lib/config/core.js", () => ({
	getConfig: (_tenant: string | null, keyPath: string[]) => settings[keyPath.join(".")],
	getTenants: () => [],
	isModuleEnabled: () => true,
	initGlobalConfig: vi.fn(),
}));
vi.mock("../src/lib/database/tables.js", () => ({ isIndexJobRunning: () => false }));
vi.mock("../src/lib/database/core.js", () => {
	const run = async (sql: string, params: unknown[] = []) => {
		db.queries.push({ sql, params });
		return [db.answer(sql, params)];
	};
	return {
		connect: async () => ({ execute: run, query: run }),
		dbSimpleSelect: async (_table: string, sql: string, _extra: string, params: unknown[]) => (await run(sql, params))[0],
		dbMultiSelect: vi.fn(async () => []), dbInsert: vi.fn(), dbUpdate: vi.fn(async () => true), dbDelete: vi.fn(async () => true), dbBulkInsert: vi.fn(async () => 0),
	};
});

import { eventStore } from "../src/interfaces/relay.js";
import { applyEventsActive, deleteEvents, deletePendingRowsDB, getArchivedIdsDB, initEvents, readLoadPage } from "../src/lib/relay/database.js";
import { getBannedWhere, getRelayBans, hideRelayEvents, isRelayHidden, refreshRelayBans, unhideRelayEvents } from "../src/lib/relay/bans.js";
import { getFormerMembers, isRelayMember } from "../src/lib/relay/members.js";
import { makeEvent } from "./relay-store-helpers.js";

const pk = "3c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11289";
const other = "1c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11281";
const fail = (): never => { throw new Error("connection lost"); };

beforeEach(async () => {
	db.answer = () => [];
	await refreshRelayBans();
	db.queries.length = 0;
	eventStore.pendingDelete = new Map();
});

describe("boot load", () => {
	const row = (created_at: number) => {
		const event = makeEvent({ pubkey: pk, created_at });
		return { event_id: event.id, pubkey: pk, kind: 1, created_at, content: "x", sig: event.sig, tenantid: 1, tags: "[]", metadata: "{}" };
	};

	it("tries a failed page again instead of taking it for the end", async () => {
		let calls = 0;
		db.answer = () => ++calls < 3 ? fail() : [row(5000)];
		expect((await readLoadPage(null, null, 0))?.length).toBe(1);
		expect(calls).toBe(3);
		db.answer = fail;
		expect(await readLoadPage(null, null, 0)).toBeNull();
	});

	it("leaves to the DB what it could not load", async () => {
		const newest = Math.floor(Date.now() / 1000) - 100;
		let calls = 0;
		db.answer = () => ++calls == 1 ? [row(newest)] : fail();
		vi.useFakeTimers({ toFake: ["setTimeout"] });
		eventStore.sharedDBChunks = [];
		eventStore.relayEventsLoaded = false;
		await initEvents();
		for (let i = 0; i < 200 && !eventStore.relayEventsLoaded; i++) {
			await vi.advanceTimersByTimeAsync(60 * 1000);
			await new Promise(resolve => setImmediate(resolve));
		}
		vi.useRealTimers();
		expect(eventStore.relayEventsLoaded).toBe(true);
		expect(eventStore.eventIndex.size).toBe(1);
		// Everything up to the last event read is asked to the DB from now on.
		expect(eventStore.memoryHorizon).toBe(newest + 1);
	});

	it("removes from the DB what was deleted meanwhile", async () => {
		for (let i = 0; i < 501; i++) {
			const event = makeEvent({ pubkey: pk });
			eventStore.pendingDelete.set(event.id, event);
		}
		db.answer = sql => sql.startsWith("DELETE FROM events ") ? { affectedRows: 1 } : [];
		await deletePendingRowsDB();
		const deletes = db.queries.filter(query => query.sql.startsWith("DELETE FROM events "));
		expect(deletes.map(query => query.params.length)).toEqual([500, 1]);
		// Still hidden: they may be in memory.
		expect(eventStore.pendingDelete.size).toBe(501);
	});
});

describe("hidden events", () => {

	it("stay hidden after their deletion, until they are accepted again", async () => {
		const event = makeEvent({ pubkey: pk });
		eventStore.pendingDelete.set(event.id, event);
		await deleteEvents(event, true);
		expect(eventStore.pendingDelete.has(event.id)).toBe(false);
		expect(isRelayHidden(event)).toBe(true);
		unhideRelayEvents([event.id], true);
		expect(isRelayHidden(event)).toBe(false);
	});

	it("follow the active flag of the dashboard", async () => {
		const event = makeEvent({ pubkey: pk });
		db.answer = sql => sql.startsWith("SELECT event_id, checked FROM events WHERE id IN") ? [{ event_id: event.id }] : [];
		await applyEventsActive([7], false);
		expect(isRelayHidden(event)).toBe(true);
		// Sent again by its author: an admin made it inactive, it stays so.
		unhideRelayEvents([event.id], true);
		expect(isRelayHidden(event)).toBe(true);
		await applyEventsActive([7], true);
		expect(isRelayHidden(event)).toBe(false);
	});

	it("last as long as they are asked to", () => {
		const event = makeEvent();
		hideRelayEvents([event.id], -1);
		expect(isRelayHidden(event)).toBe(false);
	});

	it("does not send a huge list of deletions to the store reader", () => {
		for (let i = 0; i < 1000; i++) eventStore.pendingDelete.set(String(i), makeEvent());
		expect(getRelayBans().hiddenIds.length).toBe(1000);
		eventStore.pendingDelete.set("one more", makeEvent());
		expect(getRelayBans().hiddenIds.length).toBe(0);
	});
});

describe("relay bans", () => {
	const banned: Answer = sql => sql.includes("JOIN registered") ? [{ hex: pk }] : sql.includes("JOIN events") ? [{ event_id: "e".repeat(64) }] : [];

	it("survive a DB error and forget the last ban when it is lifted", async () => {
		db.answer = banned;
		await refreshRelayBans();
		expect(isRelayHidden({ id: "", pubkey: pk })).toBe(true);
		expect(getBannedWhere()).toEqual({ where: " AND pubkey NOT IN (?) AND event_id NOT IN (?)", params: [pk, "e".repeat(64)] });
		db.answer = fail;
		await refreshRelayBans();
		expect(isRelayHidden({ id: "", pubkey: pk })).toBe(true);
		db.answer = () => [];
		await refreshRelayBans();
		expect(isRelayHidden({ id: "", pubkey: pk })).toBe(false);
		expect(getBannedWhere()).toEqual({ where: "", params: [] });
	});

	it("take the membership away", async () => {
		db.answer = banned;
		await refreshRelayBans();
		expect(await isRelayMember(pk)).toBe(false);
	});

	it("tells who is not a member any more, and nothing on a DB error", async () => {
		const left = "2".repeat(64), allowed = "3".repeat(64), unknown = "4".repeat(64);
		db.answer = sql => sql.includes("FROM pubkeys") ? [{ hex: left, relaymember: 0 }, { hex: allowed, relaymember: 1 }] : sql.includes("FROM registered") ? [{ hex: other }, { hex: left }] : [];
		expect(await getFormerMembers([other, left, allowed, unknown])).toEqual([left, unknown]);
		db.answer = fail;
		expect(await getFormerMembers([other])).toBeNull();
	});
});

describe("record sets from the DB", () => {
	const past = String(Math.floor(Date.now() / 1000) - 10);
	const rows = ["a", "b", "c"].map(letter => ({ event_id: letter.repeat(64), pubkey: pk, created_at: 100 }));
	const tags = [{ event_id: rows[0].event_id, tag_value: past }, { event_id: rows[1].event_id, tag_value: "99999999999" }];
	const answer: Answer = sql => sql.includes("tag_name = 'expiration'") ? tags : rows;

	it("leave expired events out", async () => {
		db.answer = answer;
		expect((await getArchivedIdsDB({ authors: [pk] }, 5000, 100, undefined, "test", 0))?.map(record => record.id)).toEqual([rows[1].event_id, rows[2].event_id]);
	});

	it("keep their size when they were cut at the limit, which is how the caller knows", async () => {
		db.answer = answer;
		expect((await getArchivedIdsDB({ authors: [pk] }, 5000, 3, undefined, "test", 0))?.length).toBe(3);
	});

	it("keep the events when the expirations can't be read", async () => {
		db.answer = sql => sql.includes("tag_name = 'expiration'") ? fail() : rows;
		expect((await getArchivedIdsDB({ authors: [pk] }, 5000, 100, undefined, "test", 0))?.length).toBe(3);
	});
});
