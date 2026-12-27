import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

// Whether the store may be served: only when it got everything MySQL did.
const settings: { [key: string]: unknown } = { "relay.storage": "mysql", "relay.lmdb.minFreeMB": 0 };

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../src/lib/diagnostics.js", () => ({ registerGauge: vi.fn() }));
vi.mock("../src/lib/database/core.js", () => ({ connect: vi.fn(async () => { throw new Error("no database in tests"); }) }));
vi.mock("../src/lib/config/core.js", () => ({
	getConfig: (_tenant: string | null, keyPath: string[]) => settings[keyPath.join(".")],
	getTenants: () => [],
	isModuleEnabled: () => true,
}));

import { GAP_MARK, IMPORT_DONE_MARK, closeStore, getStoreCount, getStoreMark, openStore } from "../src/lib/relay/store/env.js";
import { ImportSource, importEvents } from "../src/lib/relay/store/import.js";
import { closeRelayStore, getRelayStore, initRelayStore, isServingFromStore, shadowDeleteEvents, shadowPutEvents, shadowVanishPubkey } from "../src/lib/relay/store/shadow.js";
import { idKey } from "../src/lib/relay/store/keys.js";
import { makeEvent } from "./relay-store-helpers.js";

const pk = "3c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11289";
const other = "1c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11281";
const nothing: ImportSource = async () => ({ rows: [], cursor: "", done: true });
const dirs: string[] = [];
let dir = "";

// The free space is read once a minute.
const base = Date.now();
let minutes = 0;
const nextMinute = (): void => { vi.spyOn(Date, "now").mockReturnValue(base + ++minutes * 61 * 1000); };

const until = async (check: () => boolean): Promise<boolean> => {
	for (let i = 0; i < 100 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
	return check();
};

// The import script, run with the relay stopped.
const runImport = async (): Promise<string> => {
	const store = openStore(dir).store!;
	const result = await importEvents(store, nothing, { getScope: () => 0 });
	await closeStore(store);
	return result.status;
};

const start = async (storage: string, receivedBetween?: () => Promise<boolean | null>): Promise<void> => {
	settings["relay.storage"] = storage;
	initRelayStore(receivedBetween);
	await new Promise(resolve => setTimeout(resolve, 20));
};

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-store-follow-"));
	dirs.push(dir);
	settings["relay.lmdb.path"] = dir;
	settings["relay.lmdb.minFreeMB"] = 0;
});
afterEach(async () => {
	vi.restoreAllMocks();
	await closeRelayStore();
});
afterAll(() => dirs.forEach(name => fs.rmSync(name, { recursive: true, force: true })));

describe("a store that stopped following the relay", () => {

	it("is served after the import, and after a restart", async () => {
		await start("lmdb");
		expect(isServingFromStore()).toBe(false);
		await closeRelayStore();

		expect(await runImport()).toBe("success");
		await start("lmdb");
		expect(isServingFromStore()).toBe(true);
		await closeRelayStore();
		await start("lmdb");
		expect(isServingFromStore()).toBe(true);
	});

	it("is not served after a run on mysql, and the next import starts from nothing", async () => {
		await runImport();
		await start("lmdb");
		await shadowPutEvents([makeEvent({ pubkey: pk })], 0);
		await closeRelayStore();

		await start("mysql");
		expect(getRelayStore()).toBeNull();

		await start("lmdb");
		expect(isServingFromStore()).toBe(false);
		expect(getStoreMark(getRelayStore()!, GAP_MARK)).toContain("mysql");
		expect(getStoreMark(getRelayStore()!, IMPORT_DONE_MARK)).toBeNull();
		await closeRelayStore();

		// What was stored may have been deleted from MySQL meanwhile.
		expect(await runImport()).toBe("success");
		await start("lmdb");
		expect(isServingFromStore()).toBe(true);
		expect(getStoreCount(getRelayStore()!)).toBe(0);
	});

	it("is not served when MySQL took events after the last time it was followed", async () => {
		await runImport();
		await start("lmdb", async () => true);
		expect(isServingFromStore()).toBe(false);
		expect(getStoreMark(getRelayStore()!, GAP_MARK)).toContain("without it");
	});

	it("waits while MySQL can't tell", async () => {
		await runImport();
		await start("lmdb", async () => null);
		expect(isServingFromStore()).toBe(false);
		expect(getStoreMark(getRelayStore()!, GAP_MARK)).toBeNull();
	});

	it("keeps the events it could not take and writes them later", async () => {
		await runImport();
		await start("shadow");
		settings["relay.lmdb.minFreeMB"] = Number.MAX_SAFE_INTEGER;
		nextMinute();
		const note = makeEvent({ pubkey: pk });
		expect(await shadowPutEvents([note], 0)).toBe(false);
		expect(fs.existsSync(path.join(dir, "left-behind"))).toBe(true);
		// A deletion goes through: it frees space.
		expect(await shadowPutEvents([makeEvent({ pubkey: pk, kind: 5, tags: [["e", "f".repeat(64)]] })], 0)).toBe(true);

		// Space again: closing writes what was left.
		settings["relay.lmdb.minFreeMB"] = 0;
		nextMinute();
		await closeRelayStore();
		expect(fs.existsSync(path.join(dir, "left-behind"))).toBe(false);
		await start("lmdb");
		expect(isServingFromStore()).toBe(true);
		expect(getRelayStore()!.id.get(idKey(note.id))).toBeDefined();
	});

	it("is out of date if the relay stopped before writing them", async () => {
		await runImport();
		await start("shadow");
		settings["relay.lmdb.minFreeMB"] = Number.MAX_SAFE_INTEGER;
		nextMinute();
		await shadowPutEvents([makeEvent()], 0);
		await closeRelayStore();
		await start("lmdb");
		expect(isServingFromStore()).toBe(false);
	});
});

describe("deletions reach the store at once", () => {

	beforeEach(nextMinute);

	it("a kind 5 takes its targets with it, and the flush does not bring them back", async () => {
		await start("shadow");
		const store = getRelayStore()!;
		const note = makeEvent({ pubkey: pk, created_at: 100 });
		const foreign = makeEvent({ pubkey: other, created_at: 100 });
		await shadowPutEvents([note, foreign], 0);
		await shadowPutEvents([makeEvent({ pubkey: pk, kind: 5, created_at: 200, tags: [["e", note.id], ["e", foreign.id]] })], 0);
		expect(store.id.get(idKey(note.id))).toBeUndefined();
		expect(store.id.get(idKey(foreign.id))).toBeDefined();

		// storeEvents writes what was still waiting for MySQL.
		await shadowPutEvents([note], undefined, true);
		expect(store.id.get(idKey(note.id))).toBeUndefined();
	});

	it("follows a deletion by id and a request to vanish", async () => {
		await start("shadow");
		const store = getRelayStore()!;
		const note = makeEvent({ pubkey: other, created_at: 100 });
		await shadowPutEvents([note, makeEvent({ pubkey: pk, created_at: 100 }), makeEvent({ pubkey: other, kind: 1059, created_at: 100, tags: [["p", pk]] })], 0);
		shadowDeleteEvents([note.id]);
		expect(await until(() => getStoreCount(store) == 2)).toBe(true);
		shadowVanishPubkey(pk, 150, 0);
		expect(await until(() => getStoreCount(store) == 0)).toBe(true);
	});
});
