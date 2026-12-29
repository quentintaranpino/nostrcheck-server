// The LMDB environment of the relay store: one directory, thirteen sub-databases, all with
// binary keys and values we encode ourselves (keys.ts, record.ts).
//
// No logger here: this module is also loaded by worker threads and scripts. Functions return
// a status and the caller logs it.

import fs from "fs";
import nodePath from "path";
import { open } from "lmdb";

import { StoreDB, StoreEnv, StoreOpenResult } from "../../../interfaces/relaystore.js";
import { metaKey, u32Value } from "./keys.js";

const STORE_SCHEMA_VERSION = 1;
const STORE_MAX_DBS = 16;
const STORE_DEFAULT_PAGE_SIZE = 8192;
// Events over this size are LZ4-compressed by lmdb-js in its write thread. Part of the
// on-disk format: the env must always be opened with the same value.
const STORE_COMPRESSION_THRESHOLD = 500;

const META_SCHEMA = "schema";
const META_SEQ = "seq";
const META_COUNT = "count";
const META_SCOPES = "scopes";
// Set by the import when everything MySQL had is in the store.
const IMPORT_DONE_MARK = "import:done";
const IMPORT_CURSOR_PREFIX = "import:cursor:";
// Set when MySQL took events or deletions the store did not get: what it holds can't be
// trusted, and the next import starts from an empty store. The value is the reason.
const GAP_MARK = "import:gap";
// Set once relay.storage = "lmdb-only" is in force: from then on MySQL doesn't have the events
// this store takes, so nothing may empty it to import again.
const ONLY_MARK = "only";
// Requests to vanish still being carried out, "vanish:<scope>:<pubkey>" with its created_at.
const VANISH_PREFIX = "vanish:";
// When the store was last known to follow the relay, in seconds.
const META_FOLLOWED = "followed";
// Rows flushed this long after that may still be the relay's own: it is written once a minute.
const FOLLOWED_GRACE_SECONDS = 120;
// Note left next to the store by a process that runs without it (relay.storage = "mysql", or
// it can't be opened). Whoever opens it for writing turns it into a gap.
const BEHIND_FILE = "left-behind";

const stores: Map<string, StoreEnv> = new Map();

/**
 * Opens the relay store, or returns the one this thread already has for that path.
 * @param path - Directory of the environment (relay.lmdb.path).
 * @param options.readOnly - Readers (worker threads, tools) open it read-only; the directory has to exist.
 * @param options.pageSize - Only used when the environment is created.
 * @returns The status and the store, null on error.
 */
const openStore = (path: string, options: { readOnly?: boolean, pageSize?: number } = {}): StoreOpenResult => {

	const opened = stores.get(path);
	if (opened) {
		if (opened.readOnly && options.readOnly != true) return { status: "error", message: `store ${path} is already open read-only`, store: null };
		return { status: "success", message: "", store: opened };
	}

	const readOnly = options.readOnly == true;

	try {
		if (readOnly && !fs.existsSync(path)) return { status: "error", message: `store ${path} does not exist`, store: null };
		if (!readOnly) fs.mkdirSync(path, { recursive: true });
	} catch (error) {
		return { status: "error", message: `can't create ${path}: ${error}`, store: null };
	}

	let store: StoreEnv;
	try {
		const root = open<Buffer, Buffer>({
			path,
			maxDbs: STORE_MAX_DBS,
			pageSize: options.pageSize || STORE_DEFAULT_PAGE_SIZE,
			readOnly,
			keyEncoding: "binary",
			encoding: "binary",
			compression: false,
		});
		const sub = (name: string, compressed: boolean = false): StoreDB => root.openDB<Buffer, Buffer>(name, {
			keyEncoding: "binary",
			encoding: "binary",
			compression: compressed ? { threshold: STORE_COMPRESSION_THRESHOLD } : false,
		});
		store = {
			path, readOnly, root,
			ev: sub("ev", true), id: sub("id"), ca: sub("ca"), kc: sub("kc"), pkc: sub("pkc"), tg: sub("tg"),
			ad: sub("ad"), ex: sub("ex"), del: sub("del"), van: sub("van"), wd: sub("wd"), wc: sub("wc"), meta: sub("meta"),
		};
	} catch (error) {
		return { status: "error", message: `can't open ${path}: ${error}`, store: null };
	}

	// A store written by a newer layout is not touched.
	try {
		const schema = store.meta.get(metaKey(META_SCHEMA));
		if (schema == undefined) {
			if (!readOnly) store.meta.putSync(metaKey(META_SCHEMA), u32Value(STORE_SCHEMA_VERSION));
		} else if (schema.readUInt32BE(0) != STORE_SCHEMA_VERSION) {
			const found = schema.readUInt32BE(0);
			store.root.close();
			return { status: "error", message: `store ${path} has schema ${found}, this build reads ${STORE_SCHEMA_VERSION}`, store: null };
		}
	} catch (error) {
		return { status: "error", message: `can't read the schema of ${path}: ${error}`, store: null };
	}

	if (!readOnly) {
		try {
			const note = nodePath.join(path, BEHIND_FILE);
			if (fs.existsSync(note)) {
				if (!isOnlyCopy(store)) setStoreGap(store, fs.readFileSync(note, "utf8").trim() || "the relay ran without the store");
				fs.unlinkSync(note);
			}
		} catch (error) {
			store.root.close();
			return { status: "error", message: `can't read the notes of ${path}: ${error}`, store: null };
		}
	}

	stores.set(path, store);
	return { status: "success", message: "", store };
};

/**
 * Closes a store opened by this thread.
 * @param store - The store.
 */
const closeStore = async (store: StoreEnv): Promise<boolean> => {
	stores.delete(store.path);
	try {
		await store.root.close();
		return true;
	} catch {
		return false;
	}
};

const readCounter = (store: StoreEnv, name: string): number => {
	const value = store.meta.get(metaKey(name));
	return value == undefined ? 0 : value.readUIntBE(0, 6);
};

const writeCounter = (store: StoreEnv, name: string, value: number): void => {
	const buffer = Buffer.allocUnsafe(6);
	buffer.writeUIntBE(Math.max(0, value), 0, 6);
	store.meta.put(metaKey(name), buffer);
};

/**
 * The scopes events have been written in: 0 (shared) and one per isolated tenant. Readers
 * need them to look an address up everywhere the reader can see.
 */
const getStoreScopes = (store: StoreEnv): number[] => {
	const scopes = [0];
	const value = store.meta.get(metaKey(META_SCOPES));
	if (value != undefined) for (let i = 0; i + 1 < value.length; i += 2) scopes.push(value.readUInt16BE(i));
	return scopes;
};

/**
 * Remembers a scope the first time an event is written in it. Must run inside a transaction.
 */
const addStoreScope = (store: StoreEnv, scope: number): void => {
	if (scope == 0 || getStoreScopes(store).includes(scope)) return;
	const added = Buffer.allocUnsafe(2);
	added.writeUInt16BE(scope, 0);
	store.meta.put(metaKey(META_SCOPES), Buffer.concat([store.meta.get(metaKey(META_SCOPES)) ?? Buffer.alloc(0), added]));
};

/**
 * Number of events in the store, kept by the writer (no COUNT needed).
 */
const getStoreCount = (store: StoreEnv): number => readCounter(store, META_COUNT);

/**
 * A text value of `meta` (import marks and the like).
 */
const getStoreMark = (store: StoreEnv, name: string): string | null => {
	const value = store.meta.get(metaKey(name));
	return value == undefined ? null : value.toString("utf8");
};

const setStoreMark = async (store: StoreEnv, name: string, value: string): Promise<boolean> => {
	try {
		return await store.meta.put(metaKey(name), Buffer.from(value, "utf8"));
	} catch {
		return false;
	}
};

/**
 * Records that the store missed something. The import is no longer done and has to start over.
 */
const setStoreGap = (store: StoreEnv, reason: string): void => {
	store.root.transactionSync(() => {
		store.meta.put(metaKey(GAP_MARK), Buffer.from(reason, "utf8"));
		store.meta.remove(metaKey(IMPORT_DONE_MARK));
	});
};

/**
 * Whether the store has everything MySQL has: imported, and nothing missed since.
 */
const isStoreWhole = (store: StoreEnv): boolean =>
	getStoreMark(store, IMPORT_DONE_MARK) != null && getStoreMark(store, GAP_MARK) == null;

/**
 * Whether MySQL lacks events this store has, because it ran alone.
 */
const isOnlyCopy = (store: StoreEnv): boolean => getStoreMark(store, ONLY_MARK) != null;

/**
 * Leaves a note for the next process that opens the store: this one runs without it. Does
 * nothing when there is no store at that path. The store itself is not opened.
 * @param path - Directory of the environment.
 * @param reason - Why, for the log of whoever finds it.
 * @returns Whether a note was written: false without a store, or with a note already there.
 */
const leaveStoreBehind = (path: string, reason: string): boolean => {
	if (!fs.existsSync(nodePath.join(path, "data.mdb"))) return false;
	const note = nodePath.join(path, BEHIND_FILE);
	if (fs.existsSync(note)) return false;
	fs.writeFileSync(note, `${reason} (${new Date().toISOString()})`);
	return true;
};

/**
 * Takes back the note of leaveStoreBehind: what was missing is in the store.
 */
const catchUpStore = (path: string): void => fs.rmSync(nodePath.join(path, BEHIND_FILE), { force: true });

const getFollowed = (store: StoreEnv): number => readCounter(store, META_FOLLOWED);

const setFollowed = async (store: StoreEnv, seconds: number): Promise<void> => {
	const value = Buffer.allocUnsafe(6);
	value.writeUIntBE(seconds, 0, 6);
	await store.meta.put(metaKey(META_FOLLOWED), value);
};

/** Must run inside a transaction. The newest request of a pubkey is the one that counts. */
const setVanishPending = (store: StoreEnv, scope: number, pubkey: string, until: number): void => {
	const name = `${VANISH_PREFIX}${scope}:${pubkey}`;
	if ((Number(getStoreMark(store, name)) || 0) < until) store.meta.put(metaKey(name), Buffer.from(String(until), "utf8"));
};

/** The requests to vanish that something interrupted, or that are running. */
const getPendingVanishes = (store: StoreEnv): { scope: number, pubkey: string, until: number }[] =>
	Array.from(store.meta.getKeys({})).map(key => key.toString("utf8")).filter(name => name.startsWith(VANISH_PREFIX)).map(name => {
		const [, scope, pubkey] = name.split(":");
		return { scope: Number(scope), pubkey, until: Number(getStoreMark(store, name)) || 0 };
	});

/** What the request asked for is done, unless a newer one of the same pubkey came meanwhile. */
const clearVanishPending = async (store: StoreEnv, scope: number, pubkey: string, until: number): Promise<void> => {
	const name = `${VANISH_PREFIX}${scope}:${pubkey}`;
	if ((Number(getStoreMark(store, name)) || 0) <= until) await store.meta.remove(metaKey(name));
};

/**
 * Empties the store for a new import, gap mark included. seq goes on from where it was, and
 * the requests to vanish still running stay: MySQL has to finish them too.
 */
const wipeStore = (store: StoreEnv): void => {
	store.root.transactionSync(() => {
		for (const db of [store.ev, store.id, store.ca, store.kc, store.pkc, store.tg, store.ad, store.ex, store.del, store.van, store.wd, store.wc]) db?.clearSync();
		const names = Array.from(store.meta.getKeys({})).map(key => key.toString("utf8"));
		for (const name of names) if (name != META_SCHEMA && name != META_SEQ && !name.startsWith(VANISH_PREFIX)) store.meta.remove(metaKey(name));
	});
};

export { ONLY_MARK, isOnlyCopy, FOLLOWED_GRACE_SECONDS, GAP_MARK, IMPORT_CURSOR_PREFIX, setStoreGap, isStoreWhole, leaveStoreBehind, catchUpStore, getFollowed, setFollowed, wipeStore, setVanishPending, getPendingVanishes, clearVanishPending, STORE_SCHEMA_VERSION, STORE_DEFAULT_PAGE_SIZE, META_SEQ, META_COUNT, IMPORT_DONE_MARK, openStore, closeStore, readCounter, writeCounter, getStoreScopes, addStoreScope, getStoreCount, getStoreMark, setStoreMark };
