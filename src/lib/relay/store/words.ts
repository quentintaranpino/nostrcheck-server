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

const wordKey = (word: string): Buffer => Buffer.from(word, "utf8");
const wordPrefix = (word: string): Buffer => Buffer.from(`${word}\0`, "utf8");

const getWordCount = (store: StoreEnv, word: string): number => store.wc?.get(wordKey(word))?.readUInt32BE(0) ?? 0;

/**
 * Indexes the words of an event. Must run inside a transaction.
 * @param isNew - Its seq was never used, so there is nothing of it to look for.
 */
const putWords = (store: StoreEnv, event: Event, ts: number, seq: number, iv: Buffer, isNew: boolean): void => {
	if (store.wd == undefined || store.wc == undefined || !isWordKind(event.kind)) return;
	for (const word of getEventWords(event)) {
		const key = indexKey(wordPrefix(word), ts, seq);
		if (!isNew && store.wd.get(key) != undefined) continue;
		store.wd.put(key, iv);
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

/**
 * Indexes some of the events that have no words yet, in one transaction.
 * @param maxMs - How long it may hold the writer.
 * @returns Whether there are none left. Null if the transaction failed.
 */
const indexWords = async (store: StoreEnv, maxMs: number): Promise<boolean | null> => {
	if (areWordsReady(store)) return true;
	try {
		await store.root.childTransaction(() => {
			const stop = Date.now() + maxMs;
			let last = readCounter(store, META_SEQ);
			for (const { key, value } of store.ev.getRange({ start: seqKey(readCounter(store, META_WORDS) + 1) })) {
				const seq = key.readUIntBE(0, 6);
				const header = decodeRecordHeader(value);
				if (isWordKind(header.kind)) putWords(store, JSON.parse(getRecordJson(value)) as Event, header.created_at, seq, encodeIv(header.tenantid, header.kind, header.flags), false);
				if (Date.now() < stop) continue;
				last = seq;
				break;
			}
			writeCounter(store, META_WORDS, last);
		});
	} catch {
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
