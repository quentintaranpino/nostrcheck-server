import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

// The decisions of the automatic import, without MySQL: the size of its tables is made up,
// and it has no rows to read. The process it starts is a stand-in.
const settings: { [key: string]: unknown } = { "relay.storage": "lmdb", "relay.lmdb.minFreeMB": 0 };
const database = { lastId: 0, rows: 0, bytes: 0, down: false };
const lines: string[] = [];
const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock("child_process", () => ({ spawn }));
vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn((line: string) => lines.push(line)), warn: vi.fn((line: string) => lines.push(line)), error: vi.fn((line: string) => lines.push(line)) }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../src/lib/diagnostics.js", () => ({ registerGauge: vi.fn() }));
vi.mock("../src/lib/config/core.js", () => ({
	getConfig: (_: string | null, keyPath: string[]) => settings[keyPath.join(".")],
	getTenants: () => [{ id: "1", domain: "shared.example" }],
	isModuleEnabled: () => true,
}));
vi.mock("../src/lib/database/core.js", () => ({
	connect: vi.fn(async () => ({
		query: async (sql: string) => {
			if (database.down) throw new Error("no database");
			if (sql.includes("information_schema")) return [[{ name: "events", n: database.rows, bytes: database.bytes }]];
			if (sql.includes("MAX(id)")) return [[{ first: database.lastId ? 1 : null, last: database.lastId || null }]];
			return [[]];
		},
	})),
}));

import { EventEmitter } from "events";
import { GAP_MARK, IMPORT_DONE_MARK, IMPORT_CURSOR_PREFIX, getStoreMark, setStoreGap, setStoreMark } from "../src/lib/relay/store/env.js";
import { closeRelayStore, getRelayStore, initRelayStore, isServingFromStore, shadowPutEvents } from "../src/lib/relay/store/shadow.js";
import { fitsOnDisk, getImportState, importPercent, startAutoImport, stopAutoImport } from "../src/lib/relay/store/autoimport.js";
import { makeEvent } from "./relay-store-helpers.js";

const GB = 1024 ** 3;
const dirs: string[] = [];

class FakeProcess extends EventEmitter {
	exitCode: number | null = null;
	stdout = new EventEmitter();
	stderr = new EventEmitter();
	kill = vi.fn(() => { this.leave(null, "SIGTERM"); return true; });
	leave(code: number | null, signal: string | null = null) { this.exitCode = code ?? 1; this.emit("exit", code, signal); }
}

const until = async (check: () => boolean, ms: number = 3000): Promise<boolean> => {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline && !check()) await new Promise(resolve => setTimeout(resolve, 10));
	return check();
};

const open = async (): Promise<void> => {
	expect(initRelayStore()).toBe(true);
	await new Promise(resolve => setTimeout(resolve, 20));
};

beforeEach(() => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-store-auto-"));
	dirs.push(dir);
	Object.assign(settings, { "relay.storage": "lmdb", "relay.lmdb.minFreeMB": 0, "relay.lmdb.path": dir });
	Object.assign(database, { lastId: 0, rows: 0, bytes: 0, down: false });
	lines.length = 0;
	spawn.mockReset();
});
afterEach(async () => {
	await stopAutoImport();
	await closeRelayStore();
});
afterAll(() => dirs.forEach(name => fs.rmSync(name, { recursive: true, force: true })));

describe("automatic import of the relay events", () => {

	it("serves a new server from LMDB at once", async () => {
		await open();
		expect(isServingFromStore()).toBe(false);
		startAutoImport(() => false);
		expect(await until(isServingFromStore)).toBe(true);
		expect(spawn).not.toHaveBeenCalled();
		expect(getImportState().phase).toBe("none");
	});

	it("waits for the relay to load, imports, and changes without a restart", async () => {
		const child = new FakeProcess();
		spawn.mockReturnValue(child);
		Object.assign(database, { lastId: 1000, rows: 900, bytes: 1000 });
		await open();
		startAutoImport(() => false);
		expect(await until(() => getImportState().phase == "waiting")).toBe(true);
		expect(spawn).not.toHaveBeenCalled();
		await stopAutoImport();

		startAutoImport(() => true);
		expect(await until(() => spawn.mock.calls.length == 1)).toBe(true);
		expect(getImportState().phase).toBe("running");
		expect(isServingFromStore()).toBe(false);

		await setStoreMark(getRelayStore()!, IMPORT_DONE_MARK, "now");
		child.leave(0);
		expect(isServingFromStore()).toBe(true);
		expect(getImportState().phase).toBe("none");
	});

	it("says so and tries again when the import fails", async () => {
		const child = new FakeProcess();
		spawn.mockReturnValue(child);
		Object.assign(database, { lastId: 1000, rows: 900, bytes: 1000 });
		await open();
		startAutoImport();
		await until(() => spawn.mock.calls.length == 1);
		child.stderr.emit("data", Buffer.from("reading events failed"));
		child.leave(1);
		expect(getImportState().phase).toBe("failed");
		expect(isServingFromStore()).toBe(false);
		expect(lines.some(line => line.includes("reading events failed") && line.includes("in 1 minutes"))).toBe(true);
	});

	it("does not start without room on the disk", async () => {
		Object.assign(database, { lastId: 1000, rows: 900, bytes: 1e18 });
		await open();
		startAutoImport();
		expect(await until(() => getImportState().phase == "space")).toBe(true);
		expect(getImportState().needed).toBeGreaterThan(getImportState().free);
		expect(spawn).not.toHaveBeenCalled();
	});

	it("does not empty a store that has more than the database", async () => {
		await open();
		await shadowPutEvents([makeEvent(), makeEvent()], 0);
		setStoreGap(getRelayStore()!, "test");
		startAutoImport();
		expect(await until(() => getImportState().phase == "failed")).toBe(true);
		expect(getStoreMark(getRelayStore()!, GAP_MARK)).toBe("test");
		expect(getRelayStore()!.ev.getCount()).toBe(2);
		expect(spawn).not.toHaveBeenCalled();
	});

	it("leaves shadow and a database that does not answer alone", async () => {
		settings["relay.storage"] = "shadow";
		await open();
		startAutoImport();
		await new Promise(resolve => setTimeout(resolve, 60));
		expect(getStoreMark(getRelayStore()!, IMPORT_DONE_MARK)).toBeNull();
		await stopAutoImport();

		settings["relay.storage"] = "lmdb";
		database.down = true;
		startAutoImport();
		expect(await until(() => getImportState().phase == "failed")).toBe(true);
		expect(isServingFromStore()).toBe(false);
	});

	it("stops the process with the server", async () => {
		const child = new FakeProcess();
		spawn.mockReturnValue(child);
		Object.assign(database, { lastId: 1000, rows: 900, bytes: 1000 });
		await open();
		startAutoImport();
		await until(() => spawn.mock.calls.length == 1);
		await stopAutoImport();
		expect(child.kill).toHaveBeenCalled();
		expect(lines.some(line => line.includes("could not be brought"))).toBe(false);
	});

	it("knows the room it needs and how far it is", () => {
		expect(fitsOnDisk(50 * GB, 0, 60 * GB, 2 * GB)).toEqual({ fits: true, needed: 32 * GB });
		expect(fitsOnDisk(50 * GB, 0, 20 * GB, 2 * GB).fits).toBe(false);
		// Half way, what is written counts.
		expect(fitsOnDisk(50 * GB, 20 * GB, 20 * GB, 2 * GB).fits).toBe(true);
		expect(importPercent(null, 1, 100)).toBe(0);
		expect(importPercent("43", 1, 100)).toBe(43);
		expect(importPercent("100", 1, 100)).toBe(99);
		expect(importPercent("done", 1, 100)).toBe(99);
		// Old events deleted: the ids start far from 1.
		expect(importPercent("12757404", 12757404, 13007403)).toBe(0);
		expect(importPercent("12882403", 12757404, 13007403)).toBe(50);
		expect(importPercent("7", 7, 7)).toBe(99);
		expect(IMPORT_CURSOR_PREFIX).toBe("import:cursor:");
	});
});
