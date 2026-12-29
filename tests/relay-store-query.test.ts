import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { Event, Filter, matchFilter } from "nostr-tools";
import { MetadataEvent } from "../src/interfaces/relay.js";
import { StoreEnv } from "../src/interfaces/relaystore.js";
import { isAddressableKind, isReplaceableKind } from "../src/lib/relay/store/keys.js";
import { collectRecords, getAuthorKinds, queryEvents } from "../src/lib/relay/store/query.js";
import { deleteStoredEvents, putEvent, putEvents } from "../src/lib/relay/store/write.js";
import { META_WORDS, areWordsReady, indexWords } from "../src/lib/relay/store/words.js";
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
	// max_limit is for each filter (NIP-01, NIP-11), not for all of them together.
	return { ids: Array.from(merged.values()).sort(byNewest).map(event => event.id), more };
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

	it("searches by words, best match first, within its bounds", async () => {
		const store = openTempStore();
		const late = makeEvent({ pubkey: pk, created_at: 100, content: "a long note that mentions Bitcoin at the end" });
		const early = makeEvent({ pubkey: pk, created_at: 50, content: "bitcoin first" });
		const profile = makeEvent({ pubkey: pk, kind: 0, created_at: 60, content: "{\"about\":\"bitcoin\"}" });
		const reaction = makeEvent({ pubkey: pk, kind: 7, created_at: 70, content: "bitcoin" });
		const wrap = makeEvent({ pubkey: pk, kind: 1059, created_at: 80, content: "bitcoin", tags: [["p", pk]] });
		const spanish = makeEvent({ pubkey: pk, created_at: 90, content: "hola", metadata: { language: "es" } });
		const link = makeEvent({ pubkey: pk, created_at: 95, content: "see https://example.com/x" });
		const quoted = makeEvent({ pubkey: pk, created_at: 96, content: "she said \"ÑANDÚ\"\nand left" });
		await putEvents(store, [late, early, profile, reaction, wrap, spanish, link, quoted], { scope: 0, enforce: false });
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
		// What is escaped in the stored JSON is found too, and a word of the JSON itself is not.
		expect(ids({ search: "\"ñandú\"\nAND" })).toEqual([quoted.id]);
		expect(ids({ search: "created_at" })).toEqual([]);
		// Two letters are a word in some languages; blanks are no search at all.
		expect(ids({ search: "ho" })).toEqual([spanish.id]);
		expect(ids({ search: "  ", kinds: [7] })).toEqual([reaction.id]);

		const cut = queryEvents(store, [{ search: "bitcoin", limit: 1 }], 100);
		expect(cut.events.map(event => event.id)).toEqual([early.id]);
		expect(cut.more).toBe(true);
		expect(cut.plans).toEqual(["search(words)"]);
		// Gives up after reading so many events, and says the answer is not whole.
		const bounded = queryEvents(store, [{ search: "bitcoin" }], 100, { searchMaxScanned: 2 });
		expect(bounded.events.map(event => event.id)).toEqual([profile.id, late.id]);
		expect(bounded.complete).toBe(false);
	});

	it("finds notes by their words, whatever the order, the accents or the language", async () => {
		const store = openTempStore();
		const note = (created_at: number, content: string, fields: object = {}) => makeEvent({ created_at, content, ...fields });
		const apart = note(100, "My wallet for Lightning payments");
		const phrase = note(50, "the best lightning wallet");
		const accents = note(90, "El año del ñandú");
		const japanese = note(80, "今日はbitcoinの勉強をデータで");
		const article = note(70, "body", { kind: 30023, tags: [["d", "a"], ["title", "Running a relay"]] });
		const profile = note(60, JSON.stringify({ name: "Quentin", picture: "https://x.com/lightning.png" }), { kind: 0 });
		await putEvents(store, [apart, phrase, accents, japanese, article, profile], { scope: 0, enforce: false });
		const ids = (search: string, filter: object = {}) => queryEvents(store, [{ search, ...filter }], 100).events.map(event => event.id);

		// The whole phrase first, though the other is newer.
		expect(ids("lightning wallet")).toEqual([phrase.id, apart.id]);
		expect(ids("wallet light")).toEqual([apart.id, phrase.id]);
		// Only the last word may be half written.
		expect(ids("light wallet")).toEqual([]);
		expect(ids("lightning wallet unknown")).toEqual([]);
		expect(ids("ano nandu")).toEqual([accents.id]);
		expect(ids("勉強")).toEqual([japanese.id]);
		expect(ids("データ")).toEqual([japanese.id]);
		expect(ids("勉")).toEqual([japanese.id]);
		expect(ids("bitcoin")).toEqual([japanese.id]);
		expect(ids("relay")).toEqual([article.id]);
		// Of a profile its names, not the address of its picture.
		expect(ids("quen")).toEqual([profile.id]);
		expect(ids("wallet", { authors: [phrase.pubkey] })).toEqual([phrase.id]);
		expect(ids("wallet", { until: 60 })).toEqual([phrase.id]);

		await deleteStoredEvents(store, [phrase.id, apart.id]);
		expect(ids("wallet")).toEqual([]);
		expect(Array.from(store.wd!.getKeys({})).filter(key => key.toString("utf8").startsWith("wallet")).length).toBe(0);
		expect(store.wc!.get(Buffer.from("wallet"))).toBeUndefined();
	});

	it("reads the notes one by one until the older ones have their words", async () => {
		const store = openTempStore();
		const old = Array.from({ length: 300 }, (_, i) => makeEvent({ created_at: 100 + i, content: `old note number${i}` }));
		await putEvents(store, old, { scope: 0, enforce: false });
		// As a store from before the index, that then got one more event.
		store.root.transactionSync(() => { store.wd!.clearSync(); store.wc!.clearSync(); store.meta.remove(Buffer.from(META_WORDS)); });
		const late = makeEvent({ created_at: 1000, content: "late note" });
		await putEvents(store, [late], { scope: 0, enforce: false });
		const run = (search: string) => queryEvents(store, [{ search }], 500);

		expect(areWordsReady(store)).toBe(false);
		expect(run("old note").plans).toEqual(["search(kinds)"]);
		expect(run("old note").events.length).toBe(300);

		let steps = 0;
		while (await indexWords(store, 0) == false) steps++;
		expect(steps).toBeGreaterThan(100);
		expect(areWordsReady(store)).toBe(true);
		expect(run("note old").plans).toEqual(["search(words)"]);
		expect(run("note old").events.length).toBe(300);
		expect(run("late").events.map(event => event.id)).toEqual([late.id]);
		// Each event counted once.
		expect(store.wc!.get(Buffer.from("note"))!.readUInt32BE(0)).toBe(301);
	});

	it("walks the smallest index, whatever the filter names first", async () => {
		const store = openTempStore();
		const reader = "1c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11281";
		const crowd = Array.from({ length: 6000 }, (_, i) => makeEvent({ kind: 7, created_at: 1700000000 + i, tags: [["k", "1"], ["t", "nostr"]] }));
		const mine = [1, 2, 3].map(i => makeEvent({ pubkey: pk, kind: 7, created_at: 1690000000 + i, tags: [["k", "1"]] }));
		const mention = makeEvent({ kind: 1, created_at: 1690000000, tags: [["t", "nostr"], ["p", reader]] });
		await putEvents(store, [...crowd, ...mine, mention], { scope: 0, enforce: false });
		const run = (filter: Filter) => queryEvents(store, [filter], 100);

		const reactions = run({ authors: [pk], kinds: [7], "#k": ["1"] });
		expect(reactions.events.length).toBe(3);
		expect(reactions.plans).toEqual(["authors+kinds"]);
		expect(reactions.scanned).toBeLessThan(10);
		const anyKind = run({ authors: [pk], "#k": ["1"] });
		expect(anyKind.events.length).toBe(3);
		expect(anyKind.scanned).toBeLessThan(10);
		const mentions = run({ "#t": ["nostr"], "#p": [reader] });
		expect(mentions.events.map(event => event.id)).toEqual([mention.id]);
		expect(mentions.scanned).toBeLessThan(10);
		const notes = run({ kinds: [1], "#t": ["nostr"] });
		expect(notes.events.map(event => event.id)).toEqual([mention.id]);
		expect(notes.scanned).toBeLessThan(10);
	});

	it("doesn't read on for long once the limit is full", async () => {
		const store = openTempStore();
		await putEvents(store, [makeEvent({ pubkey: pk, created_at: 1700010000 }), ...Array.from({ length: 5000 }, (_, i) => makeEvent({ created_at: 1700000000 + i }))], { scope: 0, enforce: false });
		// Too many authors for a cursor each: a walk by kind, checking the author.
		const result = queryEvents(store, [{ kinds: [1], authors: [pk, "a".repeat(64)], limit: 1 }], 100, { maxCursors: 1 });
		expect(result.events.length).toBe(1);
		expect(result.scanned).toBeLessThan(2100);
		expect({ more: result.more, complete: result.complete, timedOut: result.timedOut }).toEqual({ more: false, complete: false, timedOut: false });
	});

	it("gives each filter its limit, and its share when they are too many together", async () => {
		const store = openTempStore();
		const profile = makeEvent({ pubkey: pk, kind: 0, created_at: 100 });
		await putEvents(store, [profile, ...Array.from({ length: 60 }, (_, i) => makeEvent({ created_at: 1000 + i }))], { scope: 0, enforce: false });
		const filters: Filter[] = [{ kinds: [1], limit: 50 }, { authors: [pk], kinds: [0], limit: 1 }];
		const all = queryEvents(store, filters, 50);
		expect(all.events.length).toBe(51);
		expect(all.events[50].id).toBe(profile.id);
		const cut = queryEvents(store, filters, 50, { maxTotal: 10 });
		expect(cut.events.length).toBe(10);
		expect(cut.events[9].id).toBe(profile.id);
		expect(cut.more).toBe(true);
	});

	it("doesn't let a slow filter take the time of the others, and caps the bytes", async () => {
		const store = openTempStore();
		const wanted = makeEvent({ pubkey: pk, created_at: 5 });
		await putEvents(store, [wanted, ...Array.from({ length: 3000 }, () => makeEvent({ content: "x".repeat(1000) }))], { scope: 0, enforce: false });
		const result = queryEvents(store, [{ kinds: [1], search: "not there" }, { ids: [wanted.id] }], 100, { budgetMs: 4 });
		expect(result.events.map(event => event.id)).toEqual([wanted.id]);

		const heavy = queryEvents(store, [{ kinds: [1] }, { ids: [wanted.id] }], 5000, { maxBytes: 100000 });
		expect(heavy.events.length).toBeGreaterThan(50);
		expect(heavy.events.length).toBeLessThan(100);
		expect(heavy.events.some(event => event.id == wanted.id)).toBe(true);
		expect(heavy.more).toBe(true);
	});

	it("keeps the events of isolated tenants from the readers of the others", async () => {
		const store = openTempStore();
		const [shared, isolated] = [makeEvent({ pubkey: pk, tenantid: 1 }), makeEvent({ pubkey: pk, tenantid: 5 })];
		await putEvents(store, [shared], { scope: 0, enforce: false });
		await putEvents(store, [isolated], { scope: 5, enforce: false });
		const options = { excludeTenants: [5] };
		for (const filter of [{ authors: [pk] }, { ids: [shared.id, isolated.id] }, { kinds: [1] }]) {
			expect(queryEvents(store, [filter], 100, options).events.map(event => event.id)).toEqual([shared.id]);
			expect(collectRecords(store, filter, 100, options).records.map(record => record.id)).toEqual([shared.id]);
		}
	});

	it("collects an address without a d tag the way a REQ matches it", async () => {
		const store = openTempStore();
		await putEvents(store, [makeEvent({ pubkey: pk, kind: 30023 })], { scope: 0, enforce: false });
		const filter = { authors: [pk], kinds: [30023], "#d": [""] };
		expect(queryEvents(store, [filter], 100).events).toEqual([]);
		expect(collectRecords(store, filter, 100).records).toEqual([]);
	});

	it("brings the JSON of each event as it is stored, and only what is looked at before sending", async () => {
		const store = openTempStore();
		const other = "b".repeat(64);
		const note = makeEvent({ pubkey: pk, kind: 1, created_at: 1700000002, content: "a \"note\" \u{1F426}", tags: [["t", "nostr"], ["expiration", "4000000000"]] });
		const dm = makeEvent({ pubkey: pk, kind: 4, created_at: 1700000001, tags: [["p", other]] });
		await putEvents(store, [note, dm], { scope: 0, enforce: false });
		const whole = queryEvents(store, [{ authors: [pk] }], 10);
		const light = queryEvents(store, [{ authors: [pk] }], 10, { asText: true });
		expect(whole.texts).toBeUndefined();
		expect(light.texts?.map(text => JSON.parse(text))).toEqual(whole.events);
		expect(light.events.map(event => event.id)).toEqual([note.id, dm.id]);
		expect(light.events[0].tags).toEqual([["expiration", "4000000000"]]);
		expect(light.events[1]).toEqual(whole.events[1]);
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
