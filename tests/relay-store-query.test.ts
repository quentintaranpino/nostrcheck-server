import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { Event, Filter, matchFilter } from "nostr-tools";
import { MetadataEvent } from "../src/interfaces/relay.js";
import { StoreEnv } from "../src/interfaces/relaystore.js";
import { isAddressableKind, isReplaceableKind } from "../src/lib/relay/store/keys.js";
import { collectRecords, getAuthorKinds, queryEvents } from "../src/lib/relay/store/query.js";
import { putEvent, putEvents } from "../src/lib/relay/store/write.js";
import { closeTempStores, createRandom, makeEvent, openTempStore, pick, randomHex } from "./relay-store-helpers.js";

afterAll(closeTempStores);

// Newest first, lowest id first on the same created_at (NIP-01).
const byNewest = (a: Event, b: Event): number => b.created_at - a.created_at || (a.id < b.id ? -1 : 1);

// What a relay that checks every event one by one would answer.
const bruteForce = (events: Event[], filters: Filter[], maxLimit: number): { ids: string[], more: boolean } => {
	const merged = new Map<string, Event>();
	let more = false;
	for (const filter of filters) {
		const limit = Math.min(filter.limit ?? maxLimit, maxLimit);
		const matches = events.filter(event => matchFilter(filter, event)).sort(byNewest);
		if (matches.length > limit) more = true;
		for (const event of matches.slice(0, limit)) merged.set(event.id, event);
	}
	const all = Array.from(merged.values()).sort(byNewest);
	if (all.length > maxLimit) more = true;
	return { ids: all.slice(0, maxLimit).map(event => event.id), more };
};

describe("relay store queries against brute force", () => {

	const SEED = 20261207;
	const random = createRandom(SEED);
	const pubkeys = Array.from({ length: 12 }, () => randomHex(random));
	const kinds = [0, 1, 1, 1, 3, 6, 7, 1059, 10002, 30023, 30078];
	const topics = ["nostr", "bitcoin", "Nostr", ""];
	const dTags = ["", "a", "b"];
	// Few distinct timestamps, so limits keep falling in the middle of a tie.
	const BASE = 1700000000;
	const SPAN = 400;
	let store: StoreEnv;
	const live = new Map<string, MetadataEvent>();

	beforeAll(async () => {
		store = openTempStore();
		const addresses = new Map<string, MetadataEvent>();
		const batch: MetadataEvent[] = [];
		for (let i = 0; i < 3000; i++) {
			const kind = pick(random, kinds);
			const tags: string[][] = [];
			if (isAddressableKind(kind)) tags.push(["d", pick(random, dTags)]);
			if (random() < 0.5) tags.push(["p", pick(random, pubkeys)]);
			if (random() < 0.3) tags.push(["p", pick(random, pubkeys)]);
			if (random() < 0.4) tags.push(["t", pick(random, topics)]);
			if (random() < 0.3 && batch.length > 0) tags.push(["e", pick(random, batch).id, "wss://relay.example"]);
			// Tenant 5 is isolated: its events live in their own scope.
			const event = makeEvent({ pubkey: pick(random, pubkeys), kind, created_at: BASE + Math.floor(random() * SPAN), tags, tenantid: pick(random, [1, 1, 1, 2, 5]) }, random);
			batch.push(event);

			// The reference keeps the same single version per address as the store.
			if (isReplaceableKind(kind) || isAddressableKind(kind)) {
				const key = `${event.tenantid == 5 ? 5 : 0}:${kind}:${event.pubkey}:${isAddressableKind(kind) ? tags[0][1] : ""}`;
				const current = addresses.get(key);
				if (current && (current.created_at > event.created_at || (current.created_at == event.created_at && current.id <= event.id))) continue;
				if (current) live.delete(current.id);
				addresses.set(key, event);
			}
			live.set(event.id, event);
		}
		for (let i = 0; i < batch.length; i += 500) {
			const slice = batch.slice(i, i + 500);
			await putEvents(store, slice.filter(event => event.tenantid != 5), { scope: 0, enforce: false });
			await putEvents(store, slice.filter(event => event.tenantid == 5), { scope: 5, enforce: false });
		}
	}, 60000);

	const some = <T>(values: T[], max: number): T[] => {
		const count = 1 + Math.floor(random() * max);
		return Array.from({ length: count }, () => pick(random, values));
	};

	const randomFilter = (): Filter => {
		const filter: Filter = {};
		const events = Array.from(live.values());
		const shape = random();
		if (shape < 0.2) {
			filter.ids = some(events, 30).map(event => event.id);
			if (random() < 0.3) filter.ids.push(randomHex(random));
			if (random() < 0.3) filter.kinds = some(kinds, 3);
		} else if (shape < 0.45) {
			filter.authors = some(pubkeys, random() < 0.2 ? 12 : 3);
			if (random() < 0.2) filter.authors.push(randomHex(random));
			if (random() < 0.6) filter.kinds = some(kinds, 4);
		} else if (shape < 0.6) {
			// Current versions of replaceable and addressable events.
			filter.authors = some(pubkeys, 3);
			filter.kinds = some([0, 3, 10002, 30023, 30078], 2);
			if (filter.kinds.some(isAddressableKind) && random() < 0.8) filter["#d"] = some(dTags, 2);
		} else if (shape < 0.85) {
			if (random() < 0.6) filter["#p"] = some(pubkeys, random() < 0.3 ? 8 : 2);
			if (random() < 0.4) filter["#t"] = some(topics, 2);
			if (random() < 0.3) filter["#e"] = some(events, 5).map(event => event.id);
			if (random() < 0.15) filter["#d"] = some(dTags, 2);
			if (!Object.keys(filter).some(key => key.startsWith("#"))) filter["#p"] = some(pubkeys, 2);
			if (random() < 0.4) filter.kinds = some(kinds, 3);
			if (random() < 0.3) filter.authors = some(pubkeys, 4);
		} else if (shape < 0.95) {
			filter.kinds = some(kinds, 3);
		}
		if (random() < 0.3) filter.since = BASE + Math.floor(random() * SPAN);
		if (random() < 0.3) filter.until = BASE + Math.floor(random() * SPAN);
		if (random() < 0.7) filter.limit = 1 + Math.floor(random() * (random() < 0.5 ? 10 : 200));
		return filter;
	};

	it("holds exactly the live events", () => {
		expect(store.ev.getCount()).toBe(live.size);
		const all = queryEvents(store, [{ authors: pubkeys }], 100000);
		expect(all.events.length).toBe(live.size);
		expect(all.complete).toBe(true);
	});

	it(`answers any filter like brute force (seed ${SEED})`, () => {
		const events = Array.from(live.values());
		const plans = new Set<string>();
		for (let i = 0; i < 4000; i++) {
			const filters = random() < 0.8 ? [randomFilter()] : [randomFilter(), randomFilter()];
			const maxLimit = random() < 0.2 ? 20 : 500;
			const expected = bruteForce(events, filters, maxLimit);
			const result = queryEvents(store, filters, maxLimit);
			const context = JSON.stringify({ filters, maxLimit });
			expect(result.status, context).toBe("success");
			expect(result.events.map(event => event.id), context).toEqual(expected.ids);
			expect(result.more, context).toBe(expected.more);
			expect(result.complete, context).toBe(!expected.more);
			result.plans.forEach(plan => plans.add(plan));
		}
		expect(Array.from(plans).sort()).toEqual(["address", "authors", "authors+kinds", "ids", "kinds", "none", "tag:d", "tag:e", "tag:p", "tag:t", "time"].sort());
	});

	it("collects the records of any filter like brute force, without private kinds", () => {
		const hiddenPubkeys = [pubkeys[0]];
		const events = Array.from(live.values()).filter(event => event.kind != 1059);
		let indexOnly = 0;
		for (let i = 0; i < 1500; i++) {
			const filter = randomFilter();
			const tenantid = random() < 0.3 ? pick(random, [1, 5]) : undefined;
			const hide = random() < 0.3;
			const options = { tenantid, hiddenPubkeys: hide ? hiddenPubkeys : undefined, maxCursors: random() < 0.1 ? 1 : undefined };
			const expected = events.filter(event => matchFilter(filter, event) && (tenantid == undefined || event.tenantid == tenantid) && !(hide && event.pubkey == pubkeys[0]));
			const result = collectRecords(store, filter, 100000, options);
			const context = JSON.stringify({ filter, options });
			expect(result.status, context).toBe("success");
			expect(result.complete, context).toBe(true);
			expect(result.records.map(record => record.id).sort(), context).toEqual(expected.map(event => event.id).sort());
			for (const record of result.records) {
				const event = live.get(record.id)!;
				if (record.pubkey != event.pubkey || record.created_at != event.created_at) throw new Error(`wrong record for ${record.id}`);
			}
			if (result.indexOnly) indexOnly++;

			// The cap: a part of the records and the flag.
			if (expected.length > 3) {
				const capped = collectRecords(store, filter, 3, options);
				expect(capped.tooBig, context).toBe(true);
				expect(capped.records.length, context).toBe(3);
			}
		}
		// Most filters never open an event.
		expect(indexOnly).toBeGreaterThan(1000);
	});

	it("gives the same answer when the cursor cap forces a wider plan", () => {
		const events = Array.from(live.values());
		for (let i = 0; i < 200; i++) {
			const filter = randomFilter();
			const expected = bruteForce(events, [filter], 500);
			const result = queryEvents(store, [filter], 500, { maxCursors: 1 });
			expect(result.events.map(event => event.id), JSON.stringify(filter)).toEqual(expected.ids);
			expect(result.more).toBe(expected.more);
		}
	});

	it("serves only the tenant's events when asked to", () => {
		for (const tenantid of [2, 5]) {
			const events = Array.from(live.values()).filter(event => event.tenantid == tenantid);
			for (let i = 0; i < 300; i++) {
				const filter = randomFilter();
				const expected = bruteForce(events, [filter], 500);
				const result = queryEvents(store, [filter], 500, { tenantid });
				expect(result.events.map(event => event.id), JSON.stringify(filter)).toEqual(expected.ids);
			}
		}
	});

	it("finds the kinds of an author by skipping", () => {
		for (const pubkey of pubkeys) {
			const expected = Array.from(new Set(Array.from(live.values()).filter(event => event.pubkey == pubkey).map(event => event.kind))).sort((a, b) => a - b);
			expect(getAuthorKinds(store, pubkey)).toEqual(expected);
		}
		expect(getAuthorKinds(store, randomHex(random))).toEqual([]);
	});
});

describe("relay store query semantics", () => {

	const pk = "3c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11289";

	it("cuts a tie at the limit by lowest id and says there is more", async () => {
		const store = openTempStore();
		const ids = ["c", "a", "e", "b", "d"].map(letter => letter.repeat(64));
		// Stored in an order that is not the id order.
		for (const id of ids) await putEvent(store, makeEvent({ id, pubkey: pk, created_at: 500 }), { scope: 0, enforce: false });
		await putEvent(store, makeEvent({ id: "f".repeat(64), pubkey: pk, created_at: 600 }), { scope: 0, enforce: false });

		const result = queryEvents(store, [{ authors: [pk], limit: 3 }], 100);
		expect(result.events.map(event => event.id[0])).toEqual(["f", "a", "b"]);
		expect(result.more).toBe(true);
		expect(result.complete).toBe(false);

		const all = queryEvents(store, [{ authors: [pk], limit: 6 }], 100);
		expect(all.events.map(event => event.id[0])).toEqual(["f", "a", "b", "c", "d", "e"]);
		expect(all.more).toBe(false);
		expect(all.complete).toBe(true);
	});

	it("treats since and until as inclusive and an empty list as no match", async () => {
		const store = openTempStore();
		for (const created_at of [100, 200, 300]) await putEvent(store, makeEvent({ pubkey: pk, created_at }), { scope: 0, enforce: false });
		const at = (filter: Filter): number[] => queryEvents(store, [filter], 100).events.map(event => event.created_at);
		expect(at({ authors: [pk], since: 200 })).toEqual([300, 200]);
		expect(at({ authors: [pk], until: 200 })).toEqual([200, 100]);
		expect(at({ authors: [pk], since: 200, until: 200 })).toEqual([200]);
		expect(at({ authors: [pk], since: 201, until: 199 })).toEqual([]);
		expect(at({ authors: [] })).toEqual([]);
		expect(at({ ids: [] })).toEqual([]);
		expect(at({ authors: [pk], kinds: [] })).toEqual([]);
		expect(queryEvents(store, [{ authors: [pk], limit: 0 }], 100).events).toEqual([]);
	});

	it("hides private kinds and banned events before the limit", async () => {
		const store = openTempStore();
		const reader = "1c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11281";
		const banned = "2c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11282";
		const wrapToReader = makeEvent({ pubkey: pk, kind: 1059, created_at: 500, tags: [["p", reader]] });
		const wrapToOther = makeEvent({ pubkey: pk, kind: 1059, created_at: 600, tags: [["p", pk]] });
		const dmFromReader = makeEvent({ pubkey: reader, kind: 4, created_at: 400, tags: [["p", pk]] });
		const note = makeEvent({ pubkey: pk, created_at: 300 });
		const bannedNote = makeEvent({ pubkey: banned, created_at: 700 });
		const hiddenNote = makeEvent({ pubkey: pk, created_at: 800 });
		await putEvents(store, [wrapToReader, wrapToOther, dmFromReader, note, bannedNote, hiddenNote], { scope: 0, enforce: false });
		const ids = (options: object, limit: number = 100): string[] => queryEvents(store, [{ authors: [pk, reader, banned], limit }], 100, options).events.map(event => event.id);

		// Without the rule everything is returned, as the caller filters later.
		expect(ids({}).length).toBe(6);
		expect(ids({ visibility: true })).toEqual([hiddenNote.id, bannedNote.id, note.id]);
		expect(ids({ visibility: true, authed: [reader] })).toEqual([hiddenNote.id, bannedNote.id, wrapToReader.id, dmFromReader.id, note.id]);
		expect(ids({ visibility: true, authed: [reader], hiddenPubkeys: [banned], hiddenIds: [hiddenNote.id] })).toEqual([wrapToReader.id, dmFromReader.id, note.id]);
		// Hidden events don't use up the limit.
		expect(ids({ visibility: true, hiddenPubkeys: [banned], hiddenIds: [hiddenNote.id] }, 1)).toEqual([note.id]);
	});

	it("searches content as a substring, best match first, within its bounds", async () => {
		const store = openTempStore();
		const late = makeEvent({ pubkey: pk, created_at: 100, content: "a long note that mentions Bitcoin at the end" });
		const early = makeEvent({ pubkey: pk, created_at: 50, content: "bitcoin first" });
		const profile = makeEvent({ pubkey: pk, kind: 0, created_at: 60, content: "{\"about\":\"bitcoin\"}" });
		const reaction = makeEvent({ pubkey: pk, kind: 7, created_at: 70, content: "bitcoin" });
		const wrap = makeEvent({ pubkey: pk, kind: 1059, created_at: 80, content: "bitcoin", tags: [["p", pk]] });
		const spanish = makeEvent({ pubkey: pk, created_at: 90, content: "hola", metadata: { language: "es" } });
		const link = makeEvent({ pubkey: pk, created_at: 95, content: "see https://example.com/x" });
		await putEvents(store, [late, early, profile, reaction, wrap, spanish, link], { scope: 0, enforce: false });
		const ids = (filter: object, options: object = {}) => queryEvents(store, [filter], 100, options).events.map(event => event.id);

		// Text kinds only when the filter names none; the earlier the match, the better.
		expect(ids({ search: "BitCoin" })).toEqual([early.id, profile.id, late.id]);
		expect(ids({ search: "bitcoin", kinds: [7] })).toEqual([reaction.id]);
		expect(ids({ search: "bitcoin", kinds: [1], since: 60 })).toEqual([late.id]);
		// Private kinds stay private.
		expect(ids({ search: "bitcoin", kinds: [1059] }, { visibility: true })).toEqual([]);
		// key:value looks at the metadata; a URL is just text.
		expect(ids({ search: "language:es" })).toEqual([spanish.id]);
		expect(ids({ search: "https://example" })).toEqual([link.id]);
		// Too short to be a search: the filter without it.
		expect(ids({ search: "bi", kinds: [7] })).toEqual([reaction.id]);

		const cut = queryEvents(store, [{ search: "bitcoin", limit: 1 }], 100);
		// With a limit the walk stops at the newest matches, limit and a half, and ranks those.
		expect(cut.events.map(event => event.id)).toEqual([profile.id]);
		expect(cut.more).toBe(true);
		expect(cut.plans).toEqual(["search(kinds)"]);
		// Gives up after reading so many events, and says the answer is not whole.
		const bounded = queryEvents(store, [{ search: "bitcoin" }], 100, { searchMaxScanned: 2 });
		expect(bounded.events.map(event => event.id)).toEqual([late.id]);
		expect(bounded.complete).toBe(false);
	});

	it("stops at the time budget without claiming to be complete", async () => {
		const store = openTempStore();
		const batch = Array.from({ length: 500 }, () => makeEvent({ pubkey: pk }));
		await putEvents(store, batch, { scope: 0, enforce: false });
		const result = queryEvents(store, [{ authors: [pk] }], 5000, { budgetMs: -1 });
		expect(result.status).toBe("success");
		expect(result.events.length).toBeLessThan(500);
		expect(result.more).toBe(false);
		expect(result.complete).toBe(false);
	});
});
