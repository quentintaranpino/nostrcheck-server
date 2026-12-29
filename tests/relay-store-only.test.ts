import { describe, it, expect, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

// relay.storage = "lmdb-only": the store on its own, without a server or a database.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-store-only-"));
const settings = vi.hoisted((): { [key: string]: unknown } => ({ "relay.storage": "lmdb", "relay.lmdb.minFreeMB": 0 }));
settings["relay.lmdb.path"] = dir;

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../src/lib/diagnostics.js", () => ({ registerGauge: vi.fn() }));
vi.mock("../src/lib/config/core.js", () => ({
	getConfig: (_tenant: string | null, keyPath: string[]) => settings[keyPath.join(".")],
	getTenants: () => [{ id: "1", domain: "shared.example" }],
	isModuleEnabled: () => true,
}));

import { IMPORT_DONE_MARK, GAP_MARK, getStoreCount, getStoreMark, isOnlyCopy, leaveStoreBehind, setFollowed, setStoreMark, openStore } from "../src/lib/relay/store/env.js";
import { importEvents } from "../src/lib/relay/store/import.js";
import { acceptEvent, closeRelayStore, getRelayStore, initRelayStore, isInRelayStore, isServingFromStore, isStoreOnly, readStoredEvents, recoverFromStore, shadowCheckEvents, startStoreOnly } from "../src/lib/relay/store/shadow.js";
import { makeEvent } from "./relay-store-helpers.js";

const pk = "3c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11289";
const other = "89e14be49ed0073da83b678279cd29ba5ad86cf000b6a3d1a4c3dc4aa4fdd02c";
const untouched = { getStored: vi.fn(async () => new Set<string>()), isGone: vi.fn(async () => false), save: vi.fn(async () => 0) };

afterAll(async () => {
	await closeRelayStore();
	fs.rmSync(dir, { recursive: true, force: true });
});

describe("relay.storage lmdb-only", () => {

	it("waits until the store has everything", async () => {
		settings["relay.storage"] = "lmdb-only";
		expect(initRelayStore()).toBe(true);
		expect(await startStoreOnly()).toBe(false);
		expect(isStoreOnly()).toBe(false);

		await setStoreMark(getRelayStore()!, IMPORT_DONE_MARK, "test");
		await setFollowed(getRelayStore()!, Math.floor(Date.now() / 1000));
		expect(await startStoreOnly()).toBe(true);
		expect(isStoreOnly()).toBe(true);
		expect(isOnlyCopy(getRelayStore()!)).toBe(true);
	});

	it("takes events by the rules of the store", async () => {
		const note = makeEvent({ pubkey: pk, created_at: 100, metadata: { subject: "x" } });
		expect(await acceptEvent(note, 0)).toMatchObject({ status: "success", stored: true });
		expect(await acceptEvent(note, 0)).toMatchObject({ stored: false, message: "duplicate" });
		expect(isInRelayStore(note.id)).toBe(true);

		await acceptEvent(makeEvent({ pubkey: pk, kind: 0, created_at: 200 }), 0);
		expect(await acceptEvent(makeEvent({ pubkey: pk, kind: 0, created_at: 150 }), 0)).toMatchObject({ stored: false, message: "superseded" });

		expect(await acceptEvent(makeEvent({ pubkey: other, kind: 5, created_at: 300, tags: [["e", note.id]] }), 0)).toMatchObject({ stored: true, deleted: 0 });
		expect(isInRelayStore(note.id)).toBe(true);
		expect(await acceptEvent(makeEvent({ pubkey: pk, kind: 5, created_at: 300, tags: [["e", note.id]] }), 0)).toMatchObject({ stored: true, deleted: 1 });
		expect(await acceptEvent(note, 0)).toMatchObject({ stored: false, message: "deleted" });
	});

	it("lets who a gift wrap is for delete it, and nobody else", async () => {
		const wrap = makeEvent({ kind: 1059, created_at: 100, tags: [["p", pk]] });
		await acceptEvent(wrap, 0);
		expect((await acceptEvent(makeEvent({ pubkey: other, kind: 5, created_at: 400, tags: [["e", wrap.id]] }), 0)).deleted).toBe(0);
		expect((await acceptEvent(makeEvent({ pubkey: pk, kind: 5, created_at: 400, tags: [["e", wrap.id]] }), 0)).deleted).toBe(1);
		expect((await acceptEvent(wrap, 0)).message).toBe("deleted");
	});

	it("gives an event back with its marks, for its row", async () => {
		const note = makeEvent({ pubkey: pk, created_at: 500, tags: [["t", "nostr", "extra"]] });
		await acceptEvent(note, 0);
		await shadowCheckEvents([note.id], true);
		const [stored, ...rest] = readStoredEvents([note.id, "f".repeat(64)]);
		expect(rest).toEqual([]);
		expect(stored).toMatchObject({ checked: true, event: { id: note.id, tags: note.tags, content: note.content, sig: note.sig, tenantid: 1 } });
		expect(stored.receivedAt).toBeGreaterThan(1700000000);
	});

	it("is never emptied to import again, nor written back to MySQL", async () => {
		const count = getStoreCount(getRelayStore()!);
		await closeRelayStore();
		// As a time with relay.storage = "mysql" leaves it.
		expect(leaveStoreBehind(dir, "test")).toBe(true);
		settings["relay.storage"] = "lmdb";
		expect(initRelayStore(async () => true)).toBe(true);
		const store = getRelayStore()!;
		expect(isStoreOnly()).toBe(true);
		expect(isServingFromStore() || getStoreMark(store, GAP_MARK) == null).toBe(true);
		await recoverFromStore(untouched, async () => 0);
		expect(untouched.save).not.toHaveBeenCalled();

		const read = vi.fn(async () => []);
		for (const restart of [false, true]) expect((await importEvents(store, read, { getScope: () => 0, restart })).status).toBe("error");
		expect(read).not.toHaveBeenCalled();
		expect(getStoreCount(store)).toBe(count);
	});

	it("takes nothing when it can't be opened", async () => {
		await closeRelayStore();
		const blocked = path.join(dir, "file");
		fs.writeFileSync(blocked, "");
		settings["relay.storage"] = "lmdb-only";
		settings["relay.lmdb.path"] = blocked;
		expect(openStore(blocked).store).toBeNull();
		expect(initRelayStore()).toBe(false);
		expect(isStoreOnly()).toBe(true);
		expect((await acceptEvent(makeEvent(), 0)).status).toBe("error");
	});
});
