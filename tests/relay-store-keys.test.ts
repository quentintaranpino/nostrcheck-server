import { describe, it, expect, afterAll } from "vitest";
import { SEQ_MAX, U32_MAX, adKey, caKey, delKey, exKey, hash16, idKey, indexKey, kcKey, kcPrefix, pkcKey, pkcPrefix, readTsSeq, reverseRange, seqKey, tgKey, tgPrefix, vanKey } from "../src/lib/relay/store/keys.js";
import { FLAG_CHECKED, FLAG_EXPIRES, FLAG_SCOPED, decodeIv, decodeRecord, decodeSummary, encodeIv, encodeRecord, encodeSummary, getExpiration, getIndexedTags, serializeEvent } from "../src/lib/relay/store/record.js";
import { closeTempStores, createRandom, makeEvent, openTempStore, randomHex } from "./relay-store-helpers.js";

const pk = "3c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11289";
const pk2 = "3c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec1128a";
const id = "5b4fc7fed15672fefe65d2426f67197b71ccc82aa0cc8a9e94f683eb78e07651";

afterAll(closeTempStores);

describe("relay store keys", () => {

	it("have the documented lengths", () => {
		expect(seqKey(1).length).toBe(6);
		expect(idKey(id).length).toBe(32);
		expect(caKey(1, 1).length).toBe(10);
		expect(kcKey(1, 1, 1).length).toBe(12);
		expect(pkcKey(pk, 1, 1, 1).length).toBe(44);
		expect(tgKey("e", id, 1, 1).length).toBe(27);
		expect(adKey(0, 30023, pk, "post").length).toBe(52);
		expect(exKey(1, 1).length).toBe(10);
		expect(delKey(0, "e", pk, id).length).toBe(67);
		expect(delKey(0, "a", pk, `30023:${pk}:post`).length).toBe(51);
		expect(vanKey(0, pk).length).toBe(34);
		expect(hash16("anything").length).toBe(16);
	});

	it("sort by bytes the way their numbers sort", () => {
		const random = createRandom(7);
		// Values around the byte boundaries, where little-endian or signed encodings break.
		const edges = [0, 1, 255, 256, 65535, 65536, 0x7FFFFFFF, 0x80000000, U32_MAX];
		const seqs = [1, 255, 256, 0xFFFFFFFF, 0x100000000, SEQ_MAX];
		const sign = (n: number): number => Math.sign(n);
		for (let i = 0; i < 2000; i++) {
			const a = { ts: random() < 0.5 ? edges[Math.floor(random() * edges.length)] : Math.floor(random() * U32_MAX), seq: random() < 0.5 ? seqs[Math.floor(random() * seqs.length)] : Math.floor(random() * SEQ_MAX) };
			const b = { ts: random() < 0.3 ? a.ts : Math.floor(random() * U32_MAX), seq: random() < 0.3 ? a.seq : Math.floor(random() * SEQ_MAX) };
			const expected = sign(a.ts - b.ts || a.seq - b.seq);
			expect(sign(Buffer.compare(caKey(a.ts, a.seq), caKey(b.ts, b.seq)))).toBe(expected);
			expect(sign(Buffer.compare(kcKey(1, a.ts, a.seq), kcKey(1, b.ts, b.seq)))).toBe(expected);
			expect(sign(Buffer.compare(pkcKey(pk, 7, a.ts, a.seq), pkcKey(pk, 7, b.ts, b.seq)))).toBe(expected);
			expect(sign(Buffer.compare(tgKey("p", pk, a.ts, a.seq), tgKey("p", pk, b.ts, b.seq)))).toBe(expected);
			expect(readTsSeq(pkcKey(pk, 7, a.ts, a.seq))).toEqual(a);
		}
		expect(Buffer.compare(seqKey(255), seqKey(256))).toBe(-1);
		expect(Buffer.compare(seqKey(0xFFFFFFFF), seqKey(0x100000000))).toBe(-1);
	});

	it("put the prefix before the time", () => {
		// A lower kind always sorts first, whatever the created_at.
		expect(Buffer.compare(kcKey(1, U32_MAX, SEQ_MAX), kcKey(2, 0, 1))).toBe(-1);
		expect(Buffer.compare(kcKey(255, U32_MAX, SEQ_MAX), kcKey(256, 0, 1))).toBe(-1);
		expect(Buffer.compare(pkcKey(pk, 65535, U32_MAX, SEQ_MAX), pkcKey(pk2, 0, 0, 1))).toBe(-1);
		expect(Buffer.compare(pkcKey(pk, 1, U32_MAX, SEQ_MAX), pkcKey(pk, 2, 0, 1))).toBe(-1);
		// Every key of a prefix starts with it.
		expect(pkcKey(pk, 30023, 5, 9).subarray(0, 34).equals(pkcPrefix(pk, 30023))).toBe(true);
		expect(pkcKey(pk, 30023, 5, 9).subarray(0, 32).equals(pkcPrefix(pk))).toBe(true);
		expect(tgKey("t", "nostr", 5, 9).subarray(0, 17).equals(tgPrefix("t", "nostr"))).toBe(true);
		expect(kcKey(7, 5, 9).subarray(0, 2).equals(kcPrefix(7))).toBe(true);
	});

	it("keep tag names, values, scopes and addresses apart", () => {
		expect(tgPrefix("e", id).equals(tgPrefix("E", id))).toBe(false);
		expect(tgPrefix("t", "nostr").equals(tgPrefix("t", "Nostr"))).toBe(false);
		expect(adKey(0, 30023, pk, "a").equals(adKey(0, 30023, pk, "b"))).toBe(false);
		expect(adKey(0, 30023, pk, "a").equals(adKey(3, 30023, pk, "a"))).toBe(false);
		// Replaceable kinds have one version per pubkey: the d tag does not count.
		expect(adKey(0, 10002, pk, "a").equals(adKey(0, 10002, pk, ""))).toBe(true);
		expect(adKey(0, 0, pk, "x").subarray(36).equals(Buffer.alloc(16))).toBe(true);
		expect(delKey(0, "e", pk, id).equals(delKey(0, "e", pk2, id))).toBe(false);
		expect(delKey(0, "e", pk, id).equals(delKey(1, "e", pk, id))).toBe(false);
		expect(vanKey(0, pk).equals(vanKey(1, pk))).toBe(false);
	});
});

describe("relay store ranges (lmdb-js semantics)", () => {

	it("reads a prefix newest first with since and until inclusive", () => {
		const store = openTempStore();
		const iv = encodeIv(1, 1, 0);
		store.root.transactionSync(() => {
			for (let ts = 10; ts <= 20; ts++) {
				store.kc.put(kcKey(1, ts, ts), iv);
				store.kc.put(kcKey(1, ts, ts + 100), iv);
			}
			// Neighbours that must stay out.
			store.kc.put(kcKey(0, 15, 500), iv);
			store.kc.put(kcKey(2, 15, 501), iv);
		});
		const read = (since: number, until: number): number[][] =>
			Array.from(store.kc.getRange({ ...reverseRange(kcPrefix(1), since, until), reverse: true })).map(entry => {
				const { ts, seq } = readTsSeq(entry.key);
				return [ts, seq];
			});

		expect(read(12, 13)).toEqual([[13, 113], [13, 13], [12, 112], [12, 12]]);
		expect(read(0, U32_MAX).length).toBe(22);
		expect(read(0, U32_MAX)[0]).toEqual([20, 120]);
		expect(read(20, 20)).toEqual([[20, 120], [20, 20]]);
		expect(read(21, 30)).toEqual([]);
		expect(read(0, 9)).toEqual([]);
		// The iterator is lazy: it can stop after the first entries.
		const iterator = store.kc.getRange({ ...reverseRange(kcPrefix(1), 0, U32_MAX), reverse: true })[Symbol.iterator]();
		expect(readTsSeq(iterator.next().value.key)).toEqual({ ts: 20, seq: 120 });
		if (iterator.return) iterator.return();
	});

	it("reads its own writes inside a transaction", async () => {
		const store = openTempStore();
		let inside: Buffer | undefined;
		await store.root.transaction(() => {
			store.id.put(idKey(id), caKey(5, 1));
			inside = store.id.get(idKey(id));
		});
		expect(inside?.equals(caKey(5, 1))).toBe(true);
		expect(indexKey(Buffer.alloc(0), 5, 1).equals(caKey(5, 1))).toBe(true);
	});
});

describe("relay store records", () => {

	it("round-trip an event with its header and metadata", () => {
		const event = makeEvent({ kind: 30023, tenantid: 7, content: "héllo \u{1F600} \"quoted\"\n", tags: [["d", "post"], ["expiration", "1900000000"], ["t", "nostr"]], metadata: { language: "en", tags: ["a", "b"] } });
		const record = decodeRecord(encodeRecord(event, FLAG_EXPIRES | FLAG_SCOPED, 1750000000));
		expect(record.version).toBe(1);
		expect(record.flags).toBe(FLAG_EXPIRES | FLAG_SCOPED);
		expect(record.tenantid).toBe(7);
		expect(record.kind).toBe(30023);
		expect(record.created_at).toBe(event.created_at);
		expect(record.received_at).toBe(1750000000);
		expect(record.expiration).toBe(1900000000);
		expect(record.metadata).toEqual({ language: "en", tags: ["a", "b"] });
		// Stored as it is served: the seven NIP-01 fields and nothing else.
		expect(record.json).toBe(serializeEvent(event));
		expect(Object.keys(JSON.parse(record.json))).toEqual(["id", "pubkey", "created_at", "kind", "tags", "content", "sig"]);
		expect(JSON.parse(record.json).content).toBe(event.content);
	});

	it("round-trip iv and summary", () => {
		// Index entries drop the bits that can change later.
		expect(decodeIv(encodeIv(65535, 65535, FLAG_EXPIRES | FLAG_CHECKED | FLAG_SCOPED))).toEqual({ tenantid: 65535, kind: 65535, flags: FLAG_EXPIRES | FLAG_SCOPED });
		const summary = encodeSummary(3, 1059, FLAG_CHECKED, 1900000000, id, pk);
		expect(summary.length).toBe(73);
		expect(decodeSummary(summary)).toEqual({ tenantid: 3, kind: 1059, flags: FLAG_CHECKED, expiration: 1900000000, id, pubkey: pk });
		expect(decodeIv(summary)).toEqual({ tenantid: 3, kind: 1059, flags: FLAG_CHECKED });
	});

	it("reads expirations and indexable tags", () => {
		expect(getExpiration([["expiration", "1900000000"]])).toBe(1900000000);
		expect(getExpiration([["expiration", "soon"]])).toBe(0);
		expect(getExpiration([["expiration"]])).toBe(0);
		expect(getExpiration([["expiration", "99999999999"]])).toBe(U32_MAX);
		expect(getExpiration([])).toBe(0);
		const random = createRandom(3);
		const value = randomHex(random);
		expect(getIndexedTags([["e", value], ["e", value, "wss://relay"], ["p", pk], ["alt", "text"], ["t"], ["T", ""], ["-"], ["emoji", "x"]]))
			.toEqual([["e", value], ["p", pk], ["T", ""]]);
	});
});
