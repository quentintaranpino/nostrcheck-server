import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";

const db: { queries: { sql: string, params: unknown[] }[], inserts: { table: string, rows: unknown[][] }[], updates: unknown[][] } = vi.hoisted(() => ({ queries: [], inserts: [], updates: [] }));
const settings: { [key: string]: unknown } = { "relay.limitation.max_subscriptions": 10, "relay.memoryDays": 90 };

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
		return [[]];
	};
	return {
		connect: async () => ({ execute: run, query: run }),
		dbSimpleSelect: async (_table: string, sql: string, _extra: string, params: unknown[]) => (await run(sql, params))[0],
		dbMultiSelect: vi.fn(async () => []), dbSelect: vi.fn(), dbInsert: vi.fn(), dbDelete: vi.fn(async () => true),
		dbUpdate: vi.fn(async (...args: unknown[]) => { db.updates.push(args); return true; }),
		dbBulkInsert: vi.fn(async (table: string, _columns: string[], rows: unknown[][]) => { db.inserts.push({ table, rows }); return rows.length; }),
	};
});

import { ExtendedWebSocket, MetadataEvent, eventStore } from "../src/interfaces/relay.js";
import { handleNegClose, handleNegMsg, handleNegOpen } from "../src/lib/nostr/NIP77.js";
import { addSubscription, checkWSConnectionRate, getRateKey, socketReply, socketSafeSend, subscriptions, tellSubscribers } from "../src/lib/relay/core.js";
import { deactivateSupersededDB, getNewestReplaceableDB, isEventDeletedDB, storeEvents } from "../src/lib/relay/database.js";
import { queryEvents } from "../src/lib/relay/store/query.js";
import { deleteStoredEvents, putEvent } from "../src/lib/relay/store/write.js";
import { compressEvent, decodeChunk, encodeChunk, expandEvent, validateFilter } from "../src/lib/relay/utils.js";
import { readNotes } from "../src/lib/relay/webevents.js";
import { closeTempStores, makeEvent, openTempStore } from "./relay-store-helpers.js";

const pk = "3c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11289";
const other = "1c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11281";

type FakeSocket = ExtendedWebSocket & { sent: string[], buffered: number, reads: boolean };
const makeSocket = (ip = "1.1.1.1"): FakeSocket => {
	const socket = {
		readyState: 1, sent: [] as string[], buffered: 0, reads: true,
		get bufferedAmount() { return this.buffered; },
		reqInfo: { ip, domain: "nc.test", domainId: 1 },
		send(data: string, done?: (error?: Error) => void) { this.sent.push(data); if (this.reads) done?.(); else this.buffered += data.length; },
		terminate() { this.readyState = 3; },
		close() { this.readyState = 3; },
	};
	return socket as unknown as FakeSocket;
};

beforeEach(() => {
	db.queries.length = 0;
	db.inserts.length = 0;
	db.updates.length = 0;
	subscriptions.clear();
});
afterAll(closeTempStores);

describe("content the relay compresses", () => {
	// Compressed text with the mark the relay used to write inside the content.
	const looksCompressed = "lz:" + "GYQwNiCWB2IgpgJwC4E8g".repeat(8);

	it("comes back as it was sent, whatever it looks like", async () => {
		const events = [looksCompressed, "lz:", "word ".repeat(400), "short"].map((content, i) => makeEvent({ pubkey: pk, content, created_at: 1000 - i }));
		const pending = await Promise.all(events.map(event => compressEvent(event as MetadataEvent)));
		expect(pending.map(event => event.compressed == true)).toEqual([expect.any(Boolean), false, true, false]);
		expect(pending.map(event => expandEvent(event).content)).toEqual(events.map(event => event.content));

		const chunk = await encodeChunk([...pending]);
		const rebuilt = await encodeChunk(await decodeChunk(chunk, true), false, false);
		expect((await decodeChunk(rebuilt)).map(event => event.content)).toEqual(events.map(event => event.content));
		expect((await decodeChunk(rebuilt)).some(event => "compressed" in event)).toBe(false);

		await storeEvents(pending);
		expect(db.inserts.find(insert => insert.table == "events")?.rows.map(row => row[6])).toEqual(events.map(event => event.content));
	});

	it("does not grow what a client sent", async () => {
		const event = makeEvent({ pubkey: pk, content: looksCompressed }) as MetadataEvent;
		expect(expandEvent(event).content.length).toBe(looksCompressed.length);
	});
});

describe("subscriptions", () => {
	it("refuses any # key that is not a list of strings", () => {
		expect(validateFilter({ "#t": ["nostr"], "#e": ["a".repeat(64)] })).toBe(true);
		expect(validateFilter({ "#emoji": ["x"] })).toBe(true);
		for (const value of [{}, 5, "x", true, null, [1], [["x"]]]) expect(validateFilter({ "#emoji": value })).toBe(false);
		expect(validateFilter({ "#e": ["x"] })).toBe(false);
	});

	it("one that fails does not keep an event from the rest", () => {
		const received: string[] = [];
		addSubscription("a", makeSocket(), () => { received.push("a"); });
		addSubscription("b", makeSocket(), () => { throw new Error("broken"); });
		addSubscription("c", makeSocket(), () => { received.push("c"); });
		tellSubscribers(makeEvent({ pubkey: pk }) as MetadataEvent);
		expect(received).toEqual(["a", "c"]);
	});
});

describe("clients that do not read", () => {
	it("an answer to a publication never waits", () => {
		const socket = makeSocket();
		socket.buffered = 2 << 20;
		expect(socketReply(socket, ["OK", "x", true, ""])).toBe(true);
		socket.buffered = 9 << 20;
		expect(socketReply(socket, ["OK", "x", true, ""])).toBe(false);
		expect(socket.readyState).toBe(3);
	});

	it("are hung up on when they take nothing for a while", async () => {
		vi.useFakeTimers();
		const full = makeSocket();
		full.buffered = 2 << 20;
		const stuck = makeSocket();
		stuck.reads = false;
		const answers = Promise.all([socketSafeSend(full, ["EOSE", "x"]), socketSafeSend(stuck, ["EOSE", "x"])]);
		await vi.advanceTimersByTimeAsync(10 * 1000);
		expect([full.readyState, stuck.readyState]).toEqual([1, 1]);
		await vi.advanceTimersByTimeAsync(15 * 1000);
		expect(await answers).toEqual([false, false]);
		expect([full.readyState, stuck.readyState]).toEqual([3, 3]);
		vi.useRealTimers();
	});

	it("a slow one that reads is waited for", async () => {
		vi.useFakeTimers();
		const socket = makeSocket();
		socket.buffered = 3 << 20;
		const drain = setInterval(() => { socket.buffered -= 40000; }, 1000);
		const answer = socketSafeSend(socket, ["EOSE", "x"]);
		await vi.advanceTimersByTimeAsync(60 * 1000);
		clearInterval(drain);
		expect(await answer).toBe(true);
		expect(socket.readyState).toBe(1);
		vi.useRealTimers();
	});

	it("an answer nobody wants any more is let go", async () => {
		const socket = makeSocket();
		socket.buffered = 2 << 20;
		let wanted = true;
		const answer = socketSafeSend(socket, ["EVENT", "x", {}], () => wanted);
		wanted = false;
		expect(await answer).toBe(false);
		expect(socket.readyState).toBe(1);
	});
});

describe("syncs (NIP-77)", () => {
	const setIndex = (total: number): void => {
		eventStore.eventIndex.clear();
		for (let i = 0; i < total; i++) {
			const id = i.toString(16).padStart(64, "0");
			eventStore.eventIndex.set(id, { id, chunkIndex: 0, position: 0, processed: true, created_at: 1000 + i, kind: 1, pubkey: pk, tenantid: 1 } as never);
		}
	};
	// Version and one range to the end of time with a fingerprint that matches nothing.
	const opening = "61" + "00" + "00" + "01" + "00".repeat(16);

	it("no more than four at once, however they are opened", async () => {
		setIndex(10);
		const socket = makeSocket();
		await Promise.all(Array.from({ length: 10 }, (_, i) => handleNegOpen(socket, [`s${i}`, { kinds: [1] }, opening])));
		const types = socket.sent.map(message => JSON.parse(message)[0]);
		expect(types.filter(type => type == "NEG-MSG").length).toBe(4);
		expect(types.filter(type => type == "NEG-ERR").length).toBe(6);
	});

	it("one closed while it was opening stays closed", async () => {
		setIndex(10);
		const socket = makeSocket();
		const open = handleNegOpen(socket, ["s", { kinds: [1] }, opening]);
		handleNegClose(socket, ["s"]);
		await open;
		expect(socket.sent).toEqual([]);
		await handleNegMsg(socket, ["s", opening]);
		expect(JSON.parse(socket.sent[0])[0]).toBe("NEG-ERR");
	});

	it("a big one takes from the rate limit what it costs", async () => {
		setIndex(1000);
		const socket = makeSocket("2.2.2.2");
		checkWSConnectionRate("2.2.2.2", 0, 1000, 0);
		await handleNegOpen(socket, ["s", { kinds: [1] }, opening]);
		// Its own clock: every look at it is 200 ms later, so each answer takes at least that.
		let clock = performance.now();
		const now = vi.spyOn(performance, "now").mockImplementation(() => clock += 200);
		for (let i = 0; i < 5; i++) await handleNegMsg(socket, ["s", opening]);
		now.mockRestore();
		let left = 0;
		while (left < 1000 && checkWSConnectionRate("2.2.2.2", 0, 1000).ok) left++;
		// 200 ms are 8 tokens, one of them paid by the message itself. Some come back while it runs.
		expect(1000 - left).toBeGreaterThanOrEqual(5 * 6);
		eventStore.eventIndex.clear();
	});
});

describe("what the message limit counts", () => {
	it("an address, or the site of each Cloudflare Worker", () => {
		const shared = "2a06:98c0:3600::103";
		const busy = makeSocket(shared), quiet = makeSocket(shared);
		busy.worker = "busy.test"; quiet.worker = "quiet.test";
		expect(getRateKey(makeSocket("3.3.3.3"))).toBe("3.3.3.3");
		while (checkWSConnectionRate(getRateKey(busy), 0, 100).ok);
		expect(checkWSConnectionRate(getRateKey(busy), 0, 100).ok).toBe(false);
		expect(checkWSConnectionRate(getRateKey(quiet), 0, 100).ok).toBe(true);
	});
});

describe("what goes to the database", () => {
	it("an empty tag has an empty name", async () => {
		const events = [makeEvent({ pubkey: pk, tags: [[], ["t", "a"]] }), makeEvent({ pubkey: pk, tags: [["t", "b"]] })] as MetadataEvent[];
		await storeEvents(events);
		const rows = db.inserts.find(insert => insert.table == "eventtags")?.rows ?? [];
		expect(rows.map(row => row[1])).toEqual(["", "t", "t"]);
		expect(rows.flat().includes(undefined)).toBe(false);
	});

	it("versions of isolated tenants neither count nor go away", async () => {
		await getNewestReplaceableDB(pk, 0, undefined, [4, 5]);
		await deactivateSupersededDB({ ...makeEvent({ pubkey: pk, kind: 0 }), tenantid: 1 } as MetadataEvent, undefined, [4, 5]);
		for (const query of db.queries) {
			expect(query.sql).toContain("tenantid NOT IN (?,?)");
			expect(query.params.slice(-2)).toEqual([4, 5]);
		}
		expect(db.queries.length).toBe(2);
	});

	it("the public notes keep to their tenants", async () => {
		const none = { where: "", params: [] };
		await readNotes([1], 0, "100", 5, { hiddenPubkeys: [], hiddenIds: [], excludeTenants: [4] }, none);
		await readNotes([1], 0, "100", 5, { hiddenPubkeys: [], hiddenIds: [], tenantid: 4 }, none);
		const { dbMultiSelect } = await import("../src/lib/database/core.js");
		const calls = vi.mocked(dbMultiSelect).mock.calls.slice(-2);
		expect(calls.map(call => /tenantid (NOT IN|=)/.exec(String(call[2]))?.[1])).toEqual(["NOT IN", "="]);
		expect(calls.map(call => String(call[2]).split("?").length - 1)).toEqual(calls.map(call => call[3].length));
	});
});

describe("a gift wrap deleted by whoever it was for", () => {
	const wrap = makeEvent({ pubkey: other, kind: 1059, tags: [["p", pk]] });

	it("is not taken back by the store", async () => {
		const store = openTempStore();
		const strict = { scope: 0, enforce: true };
		await putEvent(store, wrap, strict);
		await putEvent(store, makeEvent({ pubkey: pk, kind: 5, tags: [["e", wrap.id]] }), strict);
		await deleteStoredEvents(store, [wrap.id]);
		expect((await putEvent(store, wrap, strict)).stored).toBe(false);
		expect(queryEvents(store, [{ ids: [wrap.id] }], 5).events.length).toBe(0);
	});

	it("is looked for among the deletions of its recipients", async () => {
		await isEventDeletedDB(wrap as MetadataEvent);
		expect(db.queries[0].params).toEqual([wrap.id, other, pk]);
	});
});
