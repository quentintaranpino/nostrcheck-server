import { describe, it, expect, afterAll, vi } from "vitest";

// No MySQL here: the rows come from an array.
vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../src/lib/database/core.js", () => ({ connect: vi.fn(async () => { throw new Error("no database in tests"); }) }));

import { getEventHash } from "nostr-tools";
import { MetadataEvent } from "../src/interfaces/relay.js";
import { IMPORT_DONE_MARK, getStoreMark } from "../src/lib/relay/store/env.js";
import { ImportPass, ImportSource, importEvents, importLost, repairEvent } from "../src/lib/relay/store/import.js";
import { queryEvents } from "../src/lib/relay/store/query.js";
import { closeTempStores, makeEvent, openTempStore } from "./relay-store-helpers.js";

const pk = "3c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11289";
const gone = "1c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11281";
const NOW = 1800000000;

afterAll(closeTempStores);

// Events with their real id, as MySQL has them.
const signed = (fields: Partial<MetadataEvent>): MetadataEvent => {
	const event = makeEvent(fields);
	return { ...event, id: getEventHash(event) };
};

const passOf = (event: MetadataEvent): ImportPass => event.kind == 62 ? "vanish" : event.kind == 5 ? "deletions" : "events";

// Serves the rows of each pass in order; the cursor is the position in the pass.
const arraySource = (events: MetadataEvent[], failAt: number = -1): { source: ImportSource, calls: () => number } => {
	let calls = 0;
	const source: ImportSource = async (pass, cursor, limit) => {
		calls++;
		if (calls == failAt) return null;
		const rows = events.filter(event => passOf(event) == pass);
		const from = Number(cursor) || 0;
		const page = rows.slice(from, from + limit);
		return { rows: page.map(event => ({ event, receivedAt: event.created_at + 5, checked: event.kind == 1 })), cursor: String(from + page.length), done: from + page.length >= rows.length };
	};
	return { source, calls: () => calls };
};

const buildRows = (): { rows: MetadataEvent[], kept: string[] } => {
	const note = signed({ pubkey: pk, created_at: 100, content: "kept" });
	const deleted = signed({ pubkey: pk, created_at: 110, content: "deleted" });
	const profileOld = signed({ pubkey: pk, kind: 0, created_at: 100 });
	const profileNew = signed({ pubkey: pk, kind: 0, created_at: 200 });
	const expired = signed({ pubkey: pk, created_at: 120, tags: [["expiration", String(NOW - 1)]] });
	const vanished = signed({ pubkey: gone, created_at: 100 });
	const afterVanish = signed({ pubkey: gone, created_at: 500 });
	const wrap = signed({ pubkey: pk, kind: 1059, created_at: 100, tags: [["p", gone]] });
	const deletion = signed({ pubkey: pk, kind: 5, created_at: 150, tags: [["e", deleted.id]] });
	const vanish = signed({ pubkey: gone, kind: 62, created_at: 300, tags: [["relay", "ALL_RELAYS"]] });
	const broken = { ...signed({ pubkey: pk, created_at: 130 }), content: "tampered" };
	return {
		// MySQL order is arrival order: the deletion and the request come after what they remove.
		rows: [note, deleted, profileOld, profileNew, expired, vanished, wrap, deletion, vanish, afterVanish, broken],
		kept: [note.id, profileNew.id, afterVanish.id, deletion.id, vanish.id].sort(),
	};
};

const storedIds = (store: ReturnType<typeof openTempStore>): string[] =>
	queryEvents(store, [{ authors: [pk, gone] }], 1000, { now: NOW }).events.map(event => event.id).sort();

describe("relay store import", () => {

	it("resolves deletions, requests to vanish, replacements and expirations", async () => {
		const store = openTempStore();
		const { rows, kept } = buildRows();
		const result = await importEvents(store, arraySource(rows).source, { getScope: () => 0, batchSize: 3, now: NOW });

		expect(result).toMatchObject({ status: "success", read: 11, stored: 6 });
		// profileOld is stored and then replaced by profileNew.
		expect(result.skipped).toEqual({ "deleted": 1, "expired": 1, "vanished": 2, "id mismatch": 1, "replaced": 1 });
		expect(storedIds(store)).toEqual(kept);
		expect(getStoreMark(store, IMPORT_DONE_MARK)).not.toBeNull();

		const again = await importEvents(store, arraySource(rows).source, { getScope: () => 0, now: NOW });
		expect(again).toMatchObject({ status: "success", read: 0, stored: 0 });
	});

	it("keeps received_at and the checked flag of each row", async () => {
		const store = openTempStore();
		const { rows } = buildRows();
		await importEvents(store, arraySource(rows).source, { getScope: () => 0, now: NOW });
		const note = rows[0];
		const summary = Array.from(store.ca.getRange({})).map(entry => entry.value).find(value => value.toString("hex", 9, 41) == note.id);
		expect((summary?.readUInt8(4) ?? 0) & 2).toBe(2);
	});

	it("goes on from where it stopped", async () => {
		const store = openTempStore();
		const { rows, kept } = buildRows();

		// The fourth read fails: two passes done, the third half way.
		const first = arraySource(rows, 4);
		const failed = await importEvents(store, first.source, { getScope: () => 0, batchSize: 3, now: NOW });
		expect(failed.status).toBe("error");
		expect(getStoreMark(store, IMPORT_DONE_MARK)).toBeNull();
		expect(getStoreMark(store, "import:cursor:vanish")).toBe("done");
		expect(getStoreMark(store, "import:cursor:events")).toBe("3");

		const second = arraySource(rows);
		const resumed = await importEvents(store, second.source, { getScope: () => 0, batchSize: 3, now: NOW });
		expect(resumed.status).toBe("success");
		// Only the rest of the third pass is read again: 6 rows left, in batches of 3.
		expect(second.calls()).toBe(2);
		// The counts go on from the first run.
		expect(resumed.read).toBe(11);
		expect(storedIds(store)).toEqual(kept);
	});

	it("puts each tenant's events in its scope", async () => {
		const store = openTempStore();
		const shared = signed({ pubkey: pk, kind: 0, created_at: 200, tenantid: 1 });
		const isolated = signed({ pubkey: pk, kind: 0, created_at: 100, tenantid: 5 });
		const result = await importEvents(store, arraySource([shared, isolated]).source, { getScope: tenantid => tenantid == 5 ? 5 : 0, now: NOW });
		// Not the same address: the isolated tenant keeps its own, older, version.
		expect(result.stored).toBe(2);
	});

	it("undoes what the old tables lost, and only that", () => {
		const id = "a".repeat(64);
		const read = (sent: Partial<MetadataEvent>, stored: Partial<MetadataEvent>) => {
			const event = signed(sent);
			const repaired = repairEvent({ ...event, ...stored });
			return repaired != null && repaired.content == event.content && JSON.stringify(repaired.tags) == JSON.stringify(event.tags);
		};
		expect(read({ tags: [["e", id, "", "root"], ["p", id]] }, { tags: [["e", id, "root"], ["p", id]] })).toBe(true);
		expect(read({ tags: [["e", id, "wss://a.b", "reply", id]] }, { tags: [["e", id, "wss://a.b,reply," + id]] })).toBe(true);
		expect(read({ tags: [["e", id, "", "root"], ["p", id, "", "ana"]], content: "hi " }, { tags: [["e", id, "root"], ["p", id, "ana"]], content: "hi" })).toBe(true);
		expect(read({ content: "hi\n" }, { content: "hi" })).toBe(true);
		expect(read({ content: "hi there" }, { content: "hi" })).toBe(false);
	});

	it("tries again the events that were left out", async () => {
		const store = openTempStore();
		const whole = signed({ content: "whole ", tags: [["e", "b".repeat(64), "", "root"]] });
		const broken = signed({ content: "broken" });
		const rows = [{ ...whole, content: "whole", tags: [["e", "b".repeat(64), "root"]] }, { ...broken, content: "brok" }];
		const lost: string[] = [];
		const source = async (ids: string[]) => rows.filter(row => ids.includes(row.id)).map(event => ({ event, receivedAt: 1, checked: false }));
		const result = await importLost(store, source, [whole.id, broken.id, whole.id], { getScope: () => 0, onLost: id => lost.push(id) });
		expect(result).toMatchObject({ status: "success", read: 2, stored: 1, skipped: { "id mismatch": 1 } });
		expect(lost).toEqual([broken.id]);
		expect((await importLost(store, async () => null, [whole.id], { getScope: () => 0 })).status).toBe("error");
	});

	it("repairs a tag stored without its value", () => {
		const event = signed({ tags: [["-"], ["t", ""], ["e", "a".repeat(64), "", "reply"]] });
		const fromRows = { ...event, tags: [["-", ""], ["t", ""], ["e", "a".repeat(64), "", "reply"]] };
		// [name, ""] can be either reading; only one hashes to the id.
		expect(repairEvent(fromRows)).toBeNull();
		const plain = signed({ tags: [["-"], ["e", "a".repeat(64), "", "reply"]] });
		expect(repairEvent({ ...plain, tags: [["-", ""], ["e", "a".repeat(64), "", "reply"]] })?.tags).toEqual(plain.tags);
		expect(repairEvent(plain)?.id).toBe(plain.id);
		expect(repairEvent({ ...plain, content: "changed" })).toBeNull();
	});
});
