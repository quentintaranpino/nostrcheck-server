import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

// What happens when the process dies between the OK and MySQL, and what the store refuses while it serves.
const settings: { [key: string]: unknown } = { "relay.storage": "lmdb", "relay.lmdb.minFreeMB": 0 };

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../src/lib/diagnostics.js", () => ({ registerGauge: vi.fn() }));
vi.mock("../src/lib/database/core.js", () => ({ connect: vi.fn(async () => { throw new Error("no database in tests"); }) }));
vi.mock("../src/lib/config/core.js", () => ({
	getConfig: (_tenant: string | null, keyPath: string[]) => settings[keyPath.join(".")],
	getTenants: () => [],
	isModuleEnabled: () => true,
}));

import { MetadataEvent } from "../src/interfaces/relay.js";
import { IMPORT_DONE_MARK, closeStore, getPendingVanishes, getStoreCount, getStoreMark, openStore, setFollowed, setStoreGap, setStoreMark } from "../src/lib/relay/store/env.js";
import { ImportSource, importEvents } from "../src/lib/relay/store/import.js";
import { RestoreTarget, restoreToMySQL } from "../src/lib/relay/store/restore.js";
import { closeRelayStore, getRelayStore, initRelayStore, isInRelayStore, isServingFromStore, recoverFromStore, shadowPutEvents, shadowVanishPubkey } from "../src/lib/relay/store/shadow.js";
import { purgeVanished, putEvents } from "../src/lib/relay/store/write.js";
import { countEntries, makeEvent } from "./relay-store-helpers.js";

const now = (): number => Math.floor(Date.now() / 1000);
const pk = "3c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11289";
const dirs: string[] = [];
let dir = "";

const until = async (check: () => boolean): Promise<boolean> => {
	for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
	return check();
};

// MySQL, in memory.
const createMySQL = (gone: string[] = []): RestoreTarget & { rows: Map<string, MetadataEvent>, broken: boolean } => {
	const mysql = {
		rows: new Map<string, MetadataEvent>(), broken: false,
		getStored: async (ids: string[]) => { if (mysql.broken) throw new Error("down"); return new Set(ids.filter(id => mysql.rows.has(id))); },
		isGone: async (event: MetadataEvent) => gone.includes(event.id),
		save: async (events: MetadataEvent[]) => { events.forEach(event => mysql.rows.set(event.id, event)); return events.length; },
	};
	return mysql;
};

// A store already imported, as the relay finds it at a start.
const prepare = async (events: MetadataEvent[], receivedAt: number): Promise<void> => {
	const store = openStore(dir).store!;
	await putEvents(store, events, { scope: 0, enforce: false, receivedAt });
	await setStoreMark(store, IMPORT_DONE_MARK, "test");
	await setFollowed(store, now());
	await closeStore(store);
};
const start = async (): Promise<void> => {
	initRelayStore(async () => false);
	await until(isServingFromStore);
};

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-store-recover-"));
	dirs.push(dir);
	settings["relay.lmdb.path"] = dir;
});
afterEach(async () => { vi.restoreAllMocks(); await closeRelayStore(); });
afterAll(() => dirs.forEach(name => fs.rmSync(name, { recursive: true, force: true })));

describe("events only the store has", () => {

	it("go back to MySQL at the next start", async () => {
		const events = Array.from({ length: 1200 }, () => makeEvent({ tags: [["t", "x"]] }));
		await prepare(events, now() - 60);
		const mysql = createMySQL();
		events.slice(0, 700).forEach(event => mysql.rows.set(event.id, event));
		await start();
		expect(await recoverFromStore(mysql, async () => 0)).toMatchObject({ status: "success", restored: 500 });
		expect(mysql.rows.size).toBe(1200);
		expect(mysql.rows.get(events[900].id)).toMatchObject({ content: "hello", tags: [["t", "x"]], tenantid: 1 });
	});

	it("but not what was deleted, nor what MySQL never had long ago", async () => {
		const [deleted, recent] = [makeEvent(), makeEvent()];
		const old = makeEvent();
		await prepare([old], now() - 30 * 24 * 3600);
		await prepare([deleted, recent], now() - 60);
		const mysql = createMySQL([deleted.id]);
		await start();
		expect((await recoverFromStore(mysql, async () => 0))?.restored).toBe(1);
		expect([...mysql.rows.keys()]).toEqual([recent.id]);
	});

	it("stay in the store when an import would empty it and MySQL doesn't take them", async () => {
		await prepare([makeEvent(), makeEvent(), makeEvent()], now() - 60);
		const store = openStore(dir).store!;
		setStoreGap(store, "test");
		const mysql = createMySQL();
		const empty: ImportSource = async () => ({ rows: [], cursor: "", done: true });
		const run = () => importEvents(store, empty, { getScope: () => 0, beforeWipe: async () => (await restoreToMySQL(store, now(), mysql)).status == "success" });
		mysql.broken = true;
		expect((await run()).status).toBe("error");
		expect(getStoreCount(store)).toBe(3);
		mysql.broken = false;
		expect((await run()).status).toBe("success");
		expect(mysql.rows.size).toBe(3);
		await closeStore(store);
	});
});

describe("a request to vanish", () => {

	it("goes on at the next start when something interrupted it, in the store and in MySQL", async () => {
		const mine = Array.from({ length: 30 }, () => makeEvent({ pubkey: pk, created_at: 1000 }));
		await prepare(mine, now() - 60);
		await start();
		expect(await shadowPutEvents([makeEvent({ pubkey: pk, kind: 62, created_at: 2000, tags: [["relay", "ALL_RELAYS"]] })], 0)).toBe(true);
		// The process dies here: marked, nothing removed yet.
		expect(getPendingVanishes(getRelayStore()!)).toEqual([{ scope: 0, pubkey: pk, until: 2000 }]);
		await closeRelayStore();

		await start();
		const inMySQL = vi.fn(async () => 5);
		await recoverFromStore(createMySQL(mine.map(event => event.id)), inMySQL);
		expect(inMySQL).toHaveBeenCalledWith(pk, 2000, undefined);
		expect(await until(() => getPendingVanishes(getRelayStore()!).length == 0)).toBe(true);
		expect(getStoreCount(getRelayStore()!)).toBe(1);
	});

	it("stays pending while MySQL could not finish", async () => {
		await prepare([], now());
		await start();
		await shadowPutEvents([makeEvent({ pubkey: pk, kind: 62, created_at: 2000 })], 0);
		shadowVanishPubkey(pk, 2000, 0, Promise.resolve(-1));
		await new Promise(resolve => setTimeout(resolve, 80));
		expect(getPendingVanishes(getRelayStore()!)).toHaveLength(1);
	});
});

describe("the store that serves has the last word", () => {

	it("and says why it leaves an event out", async () => {
		const note = makeEvent({ pubkey: pk, created_at: 100 });
		const article = (created_at: number) => makeEvent({ pubkey: pk, kind: 30023, created_at, tags: [["d", "a"]] });
		await prepare([makeEvent({ pubkey: pk, kind: 5, created_at: 200, tags: [["e", note.id]] }), article(500)], now() - 60);
		await start();
		const reasons: string[] = [];
		const put = (event: MetadataEvent) => shadowPutEvents([event], 0, false, (_event, reason) => reasons.push(reason));
		expect(await put(note)).toBe(true);
		expect(await put(article(400))).toBe(true);
		expect(await put(makeEvent({ tags: [["expiration", "1000"]] }))).toBe(true);
		expect(reasons).toEqual(["deleted", "superseded", "expired"]);
		expect(isInRelayStore(note.id)).toBe(false);
	});
});

describe("a transaction that fails halfway", () => {

	it("leaves nothing behind", async () => {
		await prepare([], now());
		const store = openStore(dir).store!;
		const before = countEntries(store);
		const bad = makeEvent();
		// Valid until the moment it is written.
		let reads = 0;
		Object.defineProperty(bad, "content", { enumerable: true, get: () => { if (++reads > 1) throw new Error("halfway"); return "x"; } });
		const results = await putEvents(store, [makeEvent({ tags: [["p", pk]] }), bad], { scope: 0, enforce: false });
		expect(results.every(result => result.status == "error")).toBe(true);
		expect(countEntries(store)).toEqual(before);
		expect(getStoreCount(store)).toBe(0);
		// And the next one works.
		expect((await putEvents(store, [makeEvent()], { scope: 0, enforce: false }))[0].stored).toBe(true);
		expect(await purgeVanished(store, 0, pk, 10)).toBe(0);
		await closeStore(store);
	});
});

it("an import counts over a restart, and counts what a newer version took out", async () => {
	const store = openStore(dir).store!;
	const versions = [100, 200].map(created_at => makeEvent({ pubkey: pk, kind: 0, created_at }));
	const lost: string[] = [];
	const source: ImportSource = async (pass, cursor) => pass != "events" ? { rows: [], cursor: "", done: true } : { rows: cursor == "" ? versions.map(event => ({ event, receivedAt: 1, checked: false })) : [], cursor: "1", done: cursor != "" };
	const result = await importEvents(store, source, { getScope: () => 0, onLost: id => lost.push(id) });
	// The made-up ids are not the hash of the events: all of them are reported.
	expect(result).toMatchObject({ read: 2, stored: 0, skipped: { "id mismatch": 2 } });
	expect(lost).toHaveLength(2);
	expect(JSON.parse(getStoreMark(store, "import:counts")!)).toMatchObject({ read: 2 });
	await closeStore(store);
});
