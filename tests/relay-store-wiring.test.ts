import { describe, it, expect, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

// Shadow mode end to end, without a server: config, logger and diagnostics are stand-ins.
// The reader runs in a real worker thread, from the compiled worker in dist/.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-store-wiring-"));
const settings: { [key: string]: unknown } = { "relay.storage": "mysql", "relay.lmdb.path": dir, "relay.lmdb.shadowSample": 1, "relay.lmdb.minFreeMB": 0 };
const warnings: string[] = [];

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn((message: string) => warnings.push(message)), error: vi.fn((message: string) => warnings.push(message)) }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../src/lib/diagnostics.js", () => ({ registerGauge: vi.fn() }));
vi.mock("../src/lib/config/core.js", () => ({
	getConfig: (tenant: string | null, keyPath: string[]) => tenant == "isolated.example" && keyPath.join(".") == "relay.isolated" ? true : settings[keyPath.join(".")],
	getTenants: () => [{ id: "1", domain: "shared.example" }, { id: "5", domain: "isolated.example" }],
	isModuleEnabled: () => true,
}));

import { IMPORT_DONE_MARK, getStoreCount, openStore, setFollowed, setStoreMark } from "../src/lib/relay/store/env.js";
import { closeRelayStore, getRelayStorage, getRelayStore, getShadowStats, getTenantScope, initRelayStore, queryRelayStore, shadowCompareReq, shadowDeleteEvents, shadowPutEvents } from "../src/lib/relay/store/shadow.js";
import { makeEvent } from "./relay-store-helpers.js";

const pk = "3c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11289";
const hasWorker = fs.existsSync(path.resolve("./dist/lib/relay/workers/storeQuery.js"));

const until = async (check: () => boolean, ms: number = 5000): Promise<boolean> => {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (check()) return true;
		await new Promise(resolve => setTimeout(resolve, 20));
	}
	return check();
};

afterAll(async () => {
	await closeRelayStore();
	fs.rmSync(dir, { recursive: true, force: true });
});

describe("relay.storage", () => {

	it("does nothing at all with the default", () => {
		expect(getRelayStorage()).toBe("mysql");
		settings["relay.storage"] = "nonsense";
		expect(getRelayStorage()).toBe("mysql");
		settings["relay.storage"] = "mysql";

		expect(initRelayStore()).toBe(false);
		expect(getRelayStore()).toBeNull();
		shadowPutEvents([makeEvent()], 0);
		shadowDeleteEvents(["a".repeat(64)]);
		shadowCompareReq([{ ids: ["a".repeat(64)] }], 100, undefined, { events: [], more: false, complete: true }, 1);
		expect(fs.readdirSync(dir)).toEqual([]);
		expect(getShadowStats()).toEqual({});
	});

	it("takes the scope from the tenant's relay.isolated", () => {
		expect(getTenantScope(1)).toBe(0);
		expect(getTenantScope(5)).toBe(5);
		expect(getTenantScope(99)).toBe(0);
	});

	it("follows writes and deletions in shadow mode", async () => {
		// As the import leaves it: whole, and following the relay since now.
		await setStoreMark(openStore(dir).store!, IMPORT_DONE_MARK, "test");
		await setFollowed(openStore(dir).store!, Math.floor(Date.now() / 1000));

		settings["relay.storage"] = "shadow";
		expect(initRelayStore()).toBe(true);
		const store = getRelayStore()!;

		const note = makeEvent({ pubkey: pk, created_at: 100 });
		const other = makeEvent({ pubkey: pk, created_at: 200 });
		const isolated = makeEvent({ pubkey: pk, kind: 0, created_at: 50, tenantid: 5 });
		shadowPutEvents([note, other], 0);
		// Without a scope each event takes its tenant's.
		shadowPutEvents([isolated, makeEvent({ pubkey: pk, kind: 0, created_at: 60, tenantid: 1 })]);
		expect(await until(() => getStoreCount(store) == 4)).toBe(true);

		shadowDeleteEvents([other.id]);
		expect(await until(() => getStoreCount(store) == 3)).toBe(true);
	});

	it.skipIf(!hasWorker)("compares a served REQ against the store from a worker thread", async () => {
		const answer = await queryRelayStore([{ authors: [pk], kinds: [1] }], 100);
		expect(answer?.status).toBe("success");
		expect(answer?.events.length).toBe(1);

		// Same answer.
		shadowCompareReq([{ authors: [pk], kinds: [1] }], 100, undefined, { events: answer!.events, more: false, complete: true }, 3);
		expect(await until(() => getShadowStats()["authors+kinds"]?.compared == 1)).toBe(true);
		expect(getShadowStats()["authors+kinds"]).toMatchObject({ equal: 1, unexplained: 0 });

		// The relay served nothing for an event the store has: logged as unexplained.
		shadowCompareReq([{ authors: [pk], kinds: [1] }], 100, undefined, { events: [], more: false, complete: true }, 3);
		expect(await until(() => getShadowStats()["authors+kinds"]?.compared == 2)).toBe(true);
		expect(getShadowStats()["authors+kinds"]).toMatchObject({ equal: 1, unexplained: 1 });
		expect(warnings.some(message => message.includes("Unexplained difference"))).toBe(true);

		// Searches are not read from the store yet, so they are never run.
		shadowCompareReq([{ kinds: [1], search: "hello" }], 100, undefined, { events: [], more: false, complete: true }, 3);
		await new Promise(resolve => setTimeout(resolve, 100));
		expect(Object.keys(getShadowStats())).toEqual(["authors+kinds"]);

		// An isolated tenant only compares against its own events.
		const own = await queryRelayStore([{ authors: [pk] }], 100, { tenantid: 5 });
		expect(own?.events.map(event => event.tenantid ?? 5).length).toBe(1);
	});
});
