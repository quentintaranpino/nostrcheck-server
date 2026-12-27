import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));

import { StoreEnv, StoreQueryResult } from "../src/interfaces/relaystore.js";
import { closeStore, openStore } from "../src/lib/relay/store/env.js";
import { StoreReader, createReader } from "../src/lib/relay/store/reader.js";
import { deleteStoredEvents, putEvents } from "../src/lib/relay/store/write.js";
import { makeEvent } from "./relay-store-helpers.js";

// The readers run in real threads, from the compiled worker in dist/.
const hasWorker = fs.existsSync(path.resolve("./dist/lib/relay/workers/storeQuery.js"));

describe.skipIf(!hasWorker)("the threads that read the store", () => {

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-store-reader-"));
	let store: StoreEnv;
	let reader: StoreReader;
	const query = (filters: object[], options: object = {}, isCurrent?: () => boolean) =>
		reader.run<StoreQueryResult>("_queryStore", [dir, filters, 500], options, isCurrent);

	beforeAll(async () => {
		store = openStore(dir).store!;
		for (let i = 0; i < 30; i++) await putEvents(store, Array.from({ length: 2000 }, () => makeEvent({ content: "x".repeat(300) })), { scope: 0, enforce: false });
		reader = createReader(2);
		await query([{ ids: [] }]);
	}, 120000);
	afterAll(async () => {
		await reader.close();
		await closeStore(store);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("see at once what was just written and deleted", async () => {
		for (let i = 0; i < 200; i++) {
			const event = makeEvent();
			await putEvents(store, [event], { scope: 0, enforce: false });
			expect((await query([{ ids: [event.id] }]) as StoreQueryResult).events.length).toBe(1);
			await deleteStoredEvents(store, [event.id]);
			expect((await query([{ ids: [event.id] }]) as StoreQueryResult).events.length).toBe(0);
		}
	}, 60000);

	it("answer a lookup while others search", async () => {
		const event = makeEvent();
		await putEvents(store, [event], { scope: 0, enforce: false });
		// Walks everything, without the cap on events read.
		const slow = Array.from({ length: 10 }, () => query([{ search: "nowhere", kinds: [1] }], { budgetMs: 3000, searchMaxScanned: 1e9 }));
		await new Promise(resolve => setTimeout(resolve, 50));
		const started = Date.now();
		expect((await query([{ ids: [event.id] }]) as StoreQueryResult).events.length).toBe(1);
		expect(Date.now() - started).toBeLessThan(1500);
		await Promise.all(slow);
	}, 60000);

	it("don't start what nobody waits for, and say so when too many wait", async () => {
		expect(await query([{ kinds: [1] }], {}, () => false)).toBe("dropped");
		const answers = await Promise.all(Array.from({ length: 700 }, () => query([{ ids: ["a".repeat(64)] }])));
		expect(answers.filter(answer => answer == "busy").length).toBeGreaterThan(0);
		expect(answers.filter(answer => typeof answer != "string").length).toBeGreaterThan(500);
	}, 60000);
});
