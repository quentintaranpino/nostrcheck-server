import { describe, it, expect, afterAll } from "vitest";
import { getStoreCount } from "../src/lib/relay/store/env.js";
import { adKey, caKey, delKey, idKey, seqKey, vanKey } from "../src/lib/relay/store/keys.js";
import { FLAG_CHECKED, decodeRecord, decodeSummary } from "../src/lib/relay/store/record.js";
import { deleteStoredEvents, purgeVanished, putEvent, putEvents, setChecked, sweepExpired } from "../src/lib/relay/store/write.js";
import { queryEvents } from "../src/lib/relay/store/query.js";
import { closeTempStores, countEntries, makeEvent, openTempStore } from "./relay-store-helpers.js";

const pk = "3c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11289";
const other = "1c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11281";
const follow = { scope: 0, enforce: false };
const strict = { scope: 0, enforce: true };
const empty = { ev: 0, id: 0, ca: 0, kc: 0, pkc: 0, tg: 0, ad: 0, ex: 0 };

afterAll(closeTempStores);

describe("relay store writes", () => {

	it("sets and clears the moderation bit without touching the event", async () => {
		const store = openTempStore();
		const event = makeEvent({ pubkey: pk, created_at: 1000, content: "x".repeat(2000), tags: [["expiration", "1900000000"]] });
		await putEvent(store, event, follow);
		const flags = (): number[] => [decodeRecord(store.ev.get(seqKey(1))!).flags & FLAG_CHECKED, decodeSummary(store.ca.get(caKey(1000, 1))!).flags & FLAG_CHECKED];
		expect(flags()).toEqual([0, 0]);

		expect(await setChecked(store, [event.id, "nope", "a".repeat(64)], true)).toBe(1);
		expect(flags()).toEqual([FLAG_CHECKED, FLAG_CHECKED]);
		// Already set: nothing to write.
		expect(await setChecked(store, [event.id], true)).toBe(0);
		expect(queryEvents(store, [{ ids: [event.id] }], 10).events[0].content).toBe(event.content);
		expect(countEntries(store)).toEqual({ ev: 1, id: 1, ca: 1, kc: 1, pkc: 1, tg: 0, ad: 0, ex: 1 });

		expect(await setChecked(store, [event.id], false)).toBe(1);
		expect(flags()).toEqual([0, 0]);
	});

	it("stores an event with every index entry and removes them all", async () => {
		const store = openTempStore();
		const event = makeEvent({ pubkey: pk, kind: 30023, tags: [["d", "post"], ["t", "nostr"], ["t", "nostr"], ["p", other], ["expiration", "1900000000"], ["alt", "x"]] });
		const result = await putEvent(store, event, follow);
		expect(result).toMatchObject({ status: "success", stored: true, seq: 1, replaced: 0 });
		expect(countEntries(store)).toEqual({ ev: 1, id: 1, ca: 1, kc: 1, pkc: 1, tg: 3, ad: 1, ex: 1 });
		expect(getStoreCount(store)).toBe(1);

		expect(await deleteStoredEvents(store, [event.id, event.id, "nope"])).toBe(1);
		expect(countEntries(store)).toEqual(empty);
		expect(getStoreCount(store)).toBe(0);
	});

	it("skips duplicates and ephemeral events, and refuses what it can't encode", async () => {
		const store = openTempStore();
		const event = makeEvent();
		expect((await putEvent(store, event, follow)).stored).toBe(true);
		expect(await putEvent(store, event, follow)).toMatchObject({ status: "success", stored: false, message: "duplicate" });
		expect(await putEvent(store, makeEvent({ kind: 20001 }), follow)).toMatchObject({ status: "success", stored: false, message: "ephemeral" });
		expect((await putEvent(store, makeEvent({ kind: 70000 }), follow)).status).toBe("error");
		expect((await putEvent(store, makeEvent({ id: "abc" }), follow)).status).toBe("error");
		expect((await putEvent(store, makeEvent({ created_at: -1 }), follow)).status).toBe("error");
		expect(getStoreCount(store)).toBe(1);
	});

	it("gives every event of a batch its own seq", async () => {
		const store = openTempStore();
		const results = await putEvents(store, [makeEvent(), makeEvent(), makeEvent()], follow);
		expect(results.map(r => r.seq)).toEqual([1, 2, 3]);
		expect((await putEvent(store, makeEvent(), follow)).seq).toBe(4);
	});

	it("keeps one version of a replaceable event: newest, then lowest id", async () => {
		const store = openTempStore();
		const v1 = makeEvent({ pubkey: pk, kind: 0, created_at: 100, id: "b".repeat(64) });
		const v2 = makeEvent({ pubkey: pk, kind: 0, created_at: 200, id: "c".repeat(64) });
		const old = makeEvent({ pubkey: pk, kind: 0, created_at: 150 });
		const tieLoses = makeEvent({ pubkey: pk, kind: 0, created_at: 200, id: "d".repeat(64) });
		const tieWins = makeEvent({ pubkey: pk, kind: 0, created_at: 200, id: "a".repeat(64) });

		expect((await putEvent(store, v1, follow)).stored).toBe(true);
		expect(await putEvent(store, v2, follow)).toMatchObject({ stored: true, replaced: 1 });
		expect(await putEvent(store, old, follow)).toMatchObject({ stored: false, message: "superseded" });
		expect(await putEvent(store, tieLoses, follow)).toMatchObject({ stored: false, message: "superseded" });
		expect(await putEvent(store, tieWins, follow)).toMatchObject({ stored: true, replaced: 1 });

		expect(countEntries(store)).toEqual({ ...empty, ev: 1, id: 1, ca: 1, kc: 1, pkc: 1, ad: 1 });
		expect(store.id.get(idKey(tieWins.id))).toBeDefined();
		expect(store.ad.get(adKey(0, 0, pk, ""))?.toString("hex", 10, 42)).toBe(tieWins.id);
	});

	it("keys addressable events by their d tag and by scope", async () => {
		const store = openTempStore();
		const a1 = makeEvent({ pubkey: pk, kind: 30023, created_at: 100, tags: [["d", "a"]] });
		const b1 = makeEvent({ pubkey: pk, kind: 30023, created_at: 100, tags: [["d", "b"]] });
		const a2 = makeEvent({ pubkey: pk, kind: 30023, created_at: 200, tags: [["d", "a"]] });
		const isolated = makeEvent({ pubkey: pk, kind: 30023, created_at: 50, tags: [["d", "a"]], tenantid: 5 });
		await putEvents(store, [a1, b1, a2], follow);
		// An isolated tenant has its own version, even an older one.
		expect((await putEvent(store, isolated, { scope: 5, enforce: false })).stored).toBe(true);
		expect(store.ev.getCount()).toBe(3);
		expect(store.id.get(idKey(a1.id))).toBeUndefined();

		// Deleting the isolated one leaves the shared address alone.
		await deleteStoredEvents(store, [isolated.id]);
		expect(store.ad.get(adKey(5, 30023, pk, "a"))).toBeUndefined();
		expect(store.ad.get(adKey(0, 30023, pk, "a"))?.toString("hex", 10, 42)).toBe(a2.id);
	});

	it("NIP-09: follows without deleting, enforces by deleting, and never takes the event back", async () => {
		const store = openTempStore();
		const note = makeEvent({ pubkey: pk, created_at: 100 });
		const foreign = makeEvent({ pubkey: other, created_at: 100 });
		const article = makeEvent({ pubkey: pk, kind: 30023, created_at: 100, tags: [["d", "post"]] });
		await putEvents(store, [note, foreign, article], follow);

		const deletion = makeEvent({ pubkey: pk, kind: 5, created_at: 150, tags: [["e", note.id], ["e", foreign.id], ["a", `30023:${pk}:post`]] });

		// Following the current engine: tombstones only, the engine sends the deletions itself.
		const followed = await putEvent(store, deletion, follow);
		expect(followed).toMatchObject({ stored: true, deleted: 0 });
		expect(store.del.get(delKey(0, "e", pk, note.id))?.readUInt32BE(0)).toBe(150);
		expect(store.id.get(idKey(note.id))).toBeDefined();

		// Enforcing: the author's own targets go, someone else's event stays.
		await deleteStoredEvents(store, [deletion.id]);
		expect(await putEvent(store, deletion, strict)).toMatchObject({ stored: true, deleted: 2 });
		expect(store.id.get(idKey(note.id))).toBeUndefined();
		expect(store.id.get(idKey(article.id))).toBeUndefined();
		expect(store.id.get(idKey(foreign.id))).toBeDefined();

		expect(await putEvent(store, note, strict)).toMatchObject({ stored: false, message: "deleted" });
		expect(await putEvent(store, article, strict)).toMatchObject({ stored: false, message: "deleted" });
		// A version of the address newer than the deletion is a new event.
		const newer = makeEvent({ pubkey: pk, kind: 30023, created_at: 151, tags: [["d", "post"]] });
		expect((await putEvent(store, newer, strict)).stored).toBe(true);
		// Another scope never saw the deletion.
		expect((await putEvent(store, { ...note, tenantid: 5 }, { scope: 5, enforce: true })).stored).toBe(true);
	});

	it("NIP-09: a deletion can't delete a deletion", async () => {
		const store = openTempStore();
		const first = makeEvent({ pubkey: pk, kind: 5, created_at: 100, tags: [["e", "f".repeat(64)]] });
		await putEvent(store, first, strict);
		const second = makeEvent({ pubkey: pk, kind: 5, created_at: 200, tags: [["e", first.id]] });
		expect(await putEvent(store, second, strict)).toMatchObject({ stored: true, deleted: 0 });
		expect(store.id.get(idKey(first.id))).toBeDefined();
	});

	it("NIP-62: marks the request, refuses older events and purges what was stored", async () => {
		const store = openTempStore();
		const before = makeEvent({ pubkey: pk, created_at: 100, tags: [["t", "x"]] });
		const deletion = makeEvent({ pubkey: pk, kind: 5, created_at: 110, tags: [["e", "f".repeat(64)]] });
		const after = makeEvent({ pubkey: pk, created_at: 300 });
		const wrapTo = makeEvent({ pubkey: other, kind: 1059, created_at: 120, tags: [["p", pk]] });
		const mention = makeEvent({ pubkey: other, kind: 1, created_at: 120, tags: [["p", pk]] });
		const isolated = makeEvent({ pubkey: pk, created_at: 100, tenantid: 5 });
		await putEvents(store, [before, deletion, after, wrapTo, mention], follow);
		await putEvent(store, isolated, { scope: 5, enforce: false });

		const vanish = makeEvent({ pubkey: pk, kind: 62, created_at: 200, tags: [["relay", "ALL_RELAYS"]] });
		expect((await putEvent(store, vanish, strict)).stored).toBe(true);
		expect(store.van.get(vanKey(0, pk))?.readUInt32BE(0)).toBe(200);

		expect(await purgeVanished(store, 0, pk, 200)).toBe(3);
		const left = queryEvents(store, [{ ids: [before.id, deletion.id, after.id, wrapTo.id, mention.id, isolated.id, vanish.id] }], 100).events.map(e => e.id).sort();
		expect(left).toEqual([after.id, mention.id, isolated.id, vanish.id].sort());

		expect(await putEvent(store, before, strict)).toMatchObject({ stored: false, message: "vanished" });
		expect(await putEvent(store, wrapTo, strict)).toMatchObject({ stored: false, message: "vanished" });
		expect((await putEvent(store, makeEvent({ pubkey: pk, created_at: 201 }), strict)).stored).toBe(true);
		// Following the current engine, the store does not second-guess it.
		expect((await putEvent(store, before, follow)).stored).toBe(true);
	});

	it("NIP-40: refuses expired events when enforcing and sweeps the ones that expire", async () => {
		const store = openTempStore();
		const now = 1800000000;
		const gone = makeEvent({ tags: [["expiration", String(now - 10)]] });
		const soon = makeEvent({ tags: [["expiration", String(now + 10)], ["t", "x"]] });
		const never = makeEvent();
		expect(await putEvent(store, gone, { ...strict, now })).toMatchObject({ stored: false, message: "expired" });
		await putEvents(store, [gone, soon, never], { ...follow, now });
		expect(store.ex.getCount()).toBe(2);

		// Expired events are not served even before the sweep.
		expect(queryEvents(store, [{ ids: [gone.id, soon.id, never.id] }], 100, { now }).events.length).toBe(2);

		expect(await sweepExpired(store, now)).toBe(1);
		expect(await sweepExpired(store, now + 10)).toBe(0);
		expect(await sweepExpired(store, now + 11)).toBe(1);
		expect(countEntries(store)).toEqual({ ...empty, ev: 1, id: 1, ca: 1, kc: 1, pkc: 1 });
		expect(store.id.get(idKey(never.id))).toBeDefined();
	});
});
