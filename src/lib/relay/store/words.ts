// The words of the notes, for the searches (NIP-50). Two sub-databases:
//
//   wd    word 0x00 ts(4) seq(6)    iv, as any other index
//   wc    word                      in how many events it is(4)
//
// Every event is indexed as it is written. A store from before this, or one an older version
// wrote to, is brought up to date little by little (indexWords), and until then a search
// reads the notes one by one.

import { Event } from "nostr-tools";

import { StoreEnv, StoreWordGroup } from "../../../interfaces/relaystore.js";
import { SearchWords, getEventWords, isWordKind } from "../../nostr/NIP50.js";
import { META_SEQ, readCounter, writeCounter } from "./env.js";
import { indexKey, seqKey, u32Value } from "./keys.js";
import { decodeRecordHeader, encodeIv, getRecordJson } from "./record.js";

// Everything up to this seq has its words. The number goes up when words are cut another way.
const META_WORDS = "words:1";
// How many words a half written one can stand for: the most used ones, among those read.
const PARTIAL_MAX_READ = 5000;
const PARTIAL_MAX_WORDS = 32;
// Words of older events held in memory at once, some 20 MB.
const BATCH_ENTRIES = 100000;

const wordKey = (word: string): Buffer => Buffer.from(word, "utf8");
const wordPrefix = (word: string): Buffer => Buffer.from(`${word}\0`, "utf8");

const getWordCount = (store: StoreEnv, word: string): number => store.wc?.get(wordKey(word))?.readUInt32BE(0) ?? 0;

/** Indexes the words of a new event. Must run inside a transaction. */
const putWords = (store: StoreEnv, event: Event, ts: number, seq: number, iv: Buffer): void => {
	if (store.wd == undefined || store.wc == undefined || !isWordKind(event.kind)) return;
	for (const word of getEventWords(event)) {
		store.wd.put(indexKey(wordPrefix(word), ts, seq), iv);
		store.wc.put(wordKey(word), u32Value(getWordCount(store, word) + 1));
	}
};

/** Must run inside a transaction. */
const removeWords = (store: StoreEnv, event: Event, ts: number, seq: number): void => {
	if (store.wd == undefined || store.wc == undefined || !isWordKind(event.kind)) return;
	for (const word of getEventWords(event)) {
		const key = indexKey(wordPrefix(word), ts, seq);
		if (store.wd.get(key) == undefined) continue;
		store.wd.remove(key);
		const count = getWordCount(store, word) - 1;
		if (count > 0) store.wc.put(wordKey(word), u32Value(count));
		else store.wc.remove(wordKey(word));
	}
};

/** The event with this seq has its words. Must run inside the transaction that writes it. */
const followWords = (store: StoreEnv, seq: number): void => {
	if (readCounter(store, META_WORDS) == seq - 1) writeCounter(store, META_WORDS, seq);
};

const areWordsReady = (store: StoreEnv): boolean =>
	store.wd != undefined && store.wc != undefined && readCounter(store, META_WORDS) >= readCounter(store, META_SEQ);

// The older events are read in batches and their words written in the order of the index, so
// the ones that go together are written together: one by one each word is a page of its own.
interface WordBatch { entries: { key: Buffer, iv: Buffer }[], counts: Map<string, number>, words: string[], next: number, last: number, read: boolean }
const batches: WeakMap<StoreEnv, WordBatch> = new WeakMap();

const readBatch = (store: StoreEnv, batch: WordBatch, stop: number): void => {
	const end = readCounter(store, META_SEQ);
	let read = end;
	for (const { key, value } of store.ev.getRange({ start: seqKey(batch.last + 1) })) {
		const seq = key.readUIntBE(0, 6);
		const header = decodeRecordHeader(value);
		if (isWordKind(header.kind)) {
			const iv = encodeIv(header.tenantid, header.kind, header.flags);
			const entries = getEventWords(JSON.parse(getRecordJson(value)) as Event).map(word => ({ word, key: indexKey(wordPrefix(word), header.created_at, seq) }));
			// It has them already when it arrived with the index half made.
			if (entries.length > 0 && store.wd?.get(entries[0].key) == undefined) {
				for (const { word, key } of entries) {
					batch.entries.push({ key, iv });
					batch.counts.set(word, (batch.counts.get(word) ?? 0) + 1);
				}
			}
		}
		if (Date.now() < stop && batch.entries.length < BATCH_ENTRIES) continue;
		read = seq;
		break;
	}
	batch.last = read;
	batch.read = read >= end || batch.entries.length >= BATCH_ENTRIES;
	if (!batch.read) return;
	batch.entries.sort((a, b) => a.key.compare(b.key));
	batch.words = Array.from(batch.counts.keys()).sort();
};

/**
 * Goes on with the words of the events that don't have them. The counts are written first: a
 * batch cut half way is done again, and a word counted twice only makes it look more used.
 * @param maxMs - How long it may take.
 * @returns Whether there are none left. Null if a transaction failed.
 */
const indexWords = async (store: StoreEnv, maxMs: number): Promise<boolean | null> => {
	if (areWordsReady(store)) return true;
	const batch = batches.get(store) ?? { entries: [], counts: new Map(), words: [], next: 0, last: readCounter(store, META_WORDS), read: false };
	batches.set(store, batch);
	const stop = Date.now() + maxMs;
	try {
		if (!batch.read) {
			readBatch(store, batch, stop);
			return false;
		}
		let next = batch.next;
		const total = batch.words.length + batch.entries.length;
		await store.root.childTransaction(() => {
			while (next < total) {
				if (next < batch.words.length) {
					const word = batch.words[next];
					store.wc?.put(wordKey(word), u32Value(getWordCount(store, word) + (batch.counts.get(word) ?? 0)));
				} else {
					const { key, iv } = batch.entries[next - batch.words.length];
					store.wd?.put(key, iv);
				}
				next++;
				if (Date.now() >= stop) break;
			}
			if (next >= total) writeCounter(store, META_WORDS, batch.last);
		});
		batch.next = next;
		if (next >= total) batches.delete(store);
	} catch {
		batches.delete(store);
		return null;
	}
	return areWordsReady(store);
};

// The words that start like this one, the most used first.
const completeWord = (store: StoreEnv, start: string): { word: string, count: number }[] => {
	const prefix = wordKey(start);
	const found: { word: string, count: number }[] = [];
	for (const { key, value } of store.wc?.getRange({ start: prefix, limit: PARTIAL_MAX_READ }) ?? []) {
		if (key.length < prefix.length || key.compare(prefix, 0, prefix.length, 0, prefix.length) != 0) break;
		found.push({ word: key.toString("utf8"), count: value.readUInt32BE(0) });
	}
	// As it was written goes first, whatever its use.
	return found.sort((a, b) => Number(b.word == start) - Number(a.word == start) || b.count - a.count).slice(0, PARTIAL_MAX_WORDS);
};

/**
 * What each word of a search stands for in the store, the least used first.
 */
const findWords = (store: StoreEnv, search: SearchWords): StoreWordGroup[] =>
	search.words.map((word, i) => {
		const found = search.partial && i == search.words.length - 1 ? completeWord(store, word) : [{ word, count: getWordCount(store, word) }];
		return { prefixes: found.map(({ word }) => wordPrefix(word)), count: found.reduce((sum, { count }) => sum + count, 0) };
	}).sort((a, b) => a.count - b.count);

/** Whether an event has a word of each group. */
const hasWords = (store: StoreEnv, groups: StoreWordGroup[], ts: number, seq: number): boolean =>
	groups.every(group => group.prefixes.some(prefix => store.wd?.get(indexKey(prefix, ts, seq)) != undefined));

export { META_WORDS, areWordsReady, findWords, followWords, hasWords, indexWords, putWords, removeWords };
