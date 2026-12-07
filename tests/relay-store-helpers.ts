// Shared by the relay store tests: throwaway LMDB environments and made-up events. The store
// never checks signatures, so ids and sigs are just random hex.

import fs from "fs";
import os from "os";
import path from "path";

import { MetadataEvent } from "../src/interfaces/relay.js";
import { StoreEnv } from "../src/interfaces/relaystore.js";
import { closeStore, openStore } from "../src/lib/relay/store/env.js";

// Small deterministic generator: a failing run can be repeated from its seed.
const createRandom = (seed: number): (() => number) => {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6D2B79F5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
};

const randomHex = (random: () => number, bytes: number = 32): string => {
	let hex = "";
	for (let i = 0; i < bytes; i++) hex += Math.floor(random() * 256).toString(16).padStart(2, "0");
	return hex;
};

const pick = <T>(random: () => number, values: T[]): T => values[Math.floor(random() * values.length)];

let made = 0;
const makeEvent = (fields: Partial<MetadataEvent> = {}, random: () => number = Math.random): MetadataEvent => ({
	id: randomHex(random),
	pubkey: randomHex(random),
	created_at: 1700000000 + made++,
	kind: 1,
	tags: [],
	content: "hello",
	sig: randomHex(random, 64),
	tenantid: 1,
	...fields,
});

const opened: { store: StoreEnv, dir: string }[] = [];

const openTempStore = (): StoreEnv => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-store-"));
	const result = openStore(dir);
	if (result.store == null) throw new Error(result.message);
	opened.push({ store: result.store, dir });
	return result.store;
};

const closeTempStores = async (): Promise<void> => {
	for (const { store, dir } of opened.splice(0)) {
		await closeStore(store);
		fs.rmSync(dir, { recursive: true, force: true });
	}
};

// Entries in every sub-database but meta: all zero means nothing was left behind.
const countEntries = (store: StoreEnv): { [name: string]: number } => ({
	ev: store.ev.getCount(), id: store.id.getCount(), ca: store.ca.getCount(), kc: store.kc.getCount(), pkc: store.pkc.getCount(),
	tg: store.tg.getCount(), ad: store.ad.getCount(), ex: store.ex.getCount(),
});

export { createRandom, randomHex, pick, makeEvent, openTempStore, closeTempStores, countEntries };
