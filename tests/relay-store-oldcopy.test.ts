import { describe, it, expect, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

// The two steps an admin decides about the copy of the events in the database.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-store-oldcopy-"));
const state = vi.hoisted(() => ({
	settings: { "relay.storage": "lmdb", "relay.lmdb.minFreeMB": 0 } as { [key: string]: unknown },
	saves: true,
	bytes: 10 * 1024 ** 3,
	queries: [] as string[],
	oldTable: false,
	fail: "",
}));
state.settings["relay.lmdb.path"] = dir;

const query = vi.hoisted(() => vi.fn(async (sql: string) => {
	state.queries.push(sql);
	if (state.fail != "" && sql.startsWith(state.fail)) throw new Error("no");
	if (sql.includes("SUM(DATA_LENGTH")) return [[{ bytes: state.bytes }]];
	if (sql.includes("SELECT 1 FROM information_schema")) return [state.oldTable ? [{ 1: 1 }] : []];
	if (sql.includes("MAX(id)")) return [[{ id: 5000 }]];
	if (sql.startsWith("RENAME")) state.oldTable = true;
	if (sql.includes("events_old") && sql.startsWith("DROP")) { state.oldTable = false; state.bytes = 0; }
	return [[]];
}));

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../src/lib/diagnostics.js", () => ({ registerGauge: vi.fn() }));
vi.mock("../src/lib/database/core.js", () => ({ connect: async () => ({ query, getConnection: async () => ({ query, destroy: vi.fn() }) }) }));
vi.mock("../src/lib/config/core.js", () => ({
	getConfig: (_tenant: string | null, keyPath: string[]) => state.settings[keyPath.join(".")],
	setConfig: async (_tenant: string, keyPath: string[], value: unknown) => { if (state.saves) state.settings[keyPath.join(".")] = value; return state.saves; },
	getTenants: () => [{ id: "1", domain: "shared.example" }],
	isModuleEnabled: () => true,
}));

import { IMPORT_DONE_MARK, setFollowed, setStoreMark } from "../src/lib/relay/store/env.js";
import { acceptEvent, closeRelayStore, getRelayStore, initRelayStore, isStoreOnly } from "../src/lib/relay/store/shadow.js";
import { freeDatabase, getOldCopy, leaveDatabase } from "../src/lib/relay/store/oldcopy.js";
import { makeEvent } from "./relay-store-helpers.js";

const pk = "3c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11289";

afterAll(async () => {
	await closeRelayStore();
	fs.rmSync(dir, { recursive: true, force: true });
});

describe("the copy of the events in the database", () => {

	it("is not left while LMDB lacks events", async () => {
		expect(initRelayStore()).toBe(true);
		expect((await getOldCopy()).step).toBe("");
		expect((await leaveDatabase()).status).toBe("error");
		expect(state.settings["relay.storage"]).toBe("lmdb");
	});

	it("can't be deleted while it is in use", async () => {
		await setStoreMark(getRelayStore()!, IMPORT_DONE_MARK, "test");
		await setFollowed(getRelayStore()!, Math.floor(Date.now() / 1000));
		await vi.waitFor(async () => expect((await getOldCopy()).step).toBe("leave"));
		expect((await freeDatabase()).status).toBe("error");
		expect(state.queries.some(sql => /^(DROP|RENAME)/.test(sql))).toBe(false);
	});

	it("stays if the setting can't be saved", async () => {
		state.saves = false;
		expect((await leaveDatabase()).status).toBe("error");
		expect(isStoreOnly()).toBe(false);
		state.saves = true;
	});

	it("is left when asked, with no restart", async () => {
		expect((await leaveDatabase()).status).toBe("success");
		expect(isStoreOnly()).toBe(true);
		expect(state.settings["relay.storage"]).toBe("lmdb-only");
		expect(await getOldCopy()).toMatchObject({ step: "free", bytes: 10 * 1024 ** 3 });
	});

	it("is not deleted with an empty LMDB", async () => {
		expect((await freeDatabase()).status).toBe("error");
		expect(state.queries.some(sql => /^(DROP|RENAME)/.test(sql))).toBe(false);
	});

	it("says so when it could not be deleted", async () => {
		await acceptEvent(makeEvent({ pubkey: pk, created_at: 100 }), 0);
		state.fail = "RENAME";
		expect((await freeDatabase()).status).toBe("success");
		await vi.waitFor(async () => expect(await getOldCopy()).toMatchObject({ step: "free", error: expect.stringContaining("could not be deleted") }));
		expect(state.queries.some(sql => sql.startsWith("DROP") && sql.includes("_old"))).toBe(false);
		state.fail = "";
	});

	it("is deleted after the swap, events last", async () => {
		state.queries.length = 0;
		expect((await freeDatabase()).status).toBe("success");
		await vi.waitFor(async () => expect(await getOldCopy()).toMatchObject({ step: "", error: "" }));
		const steps = state.queries.filter(sql => /^RENAME|^DROP.*_old/.test(sql));
		expect(steps).toHaveLength(4);
		expect(steps[0]).toContain("events TO events_old, events_new TO events");
		expect(steps[3]).toContain("events_old");
		expect(state.queries.some(sql => sql.includes("events_new AUTO_INCREMENT = 6000"))).toBe(true);
	});
});
