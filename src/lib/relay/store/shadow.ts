// relay.storage = "shadow": the relay keeps serving from memory chunks + MySQL, and the LMDB
// store follows. Accepted events and deletions are written to it as the current engine
// decides them, and a sample of the REQs (searches aside) is run against it to log
// differences and latencies. Nothing read from LMDB reaches a client.
//
// relay.storage = "lmdb": REQ, COUNT and negentropy are answered from the store once the
// import is done, and an event gets its OK when the store has it. MySQL keeps receiving
// everything, and answers when the store can't.
//
// relay.storage = "lmdb-only": the same, and MySQL gets nothing. Its events table only keeps the
// rows of the events an admin did something with (see getEventRows in relay/database.ts). It
// starts once the store has everything MySQL had, and there is no way back.
//
// With relay.storage = "mysql" every function here returns at once.

import fs from "fs";
import path from "path";
import { Filter } from "nostr-tools";

import { logger } from "../../logger.js";
import { getConfig, getTenants, isModuleEnabled } from "../../config/core.js";
import { registerGauge } from "../../diagnostics.js";
import { MetadataEvent, StoredEventsResult } from "../../../interfaces/relay.js";
import { RelayStorage, StoreEnv, StorePageResult, StoreQueryOptions, StoreQueryResult, StoreRecordsResult, StoreWriteResult } from "../../../interfaces/relaystore.js";
import { FOLLOWED_GRACE_SECONDS, GAP_MARK, ONLY_MARK, catchUpStore, clearVanishPending, closeStore, getPendingVanishes, getFollowed, getStoreCount, getStoreMark, isOnlyCopy, isStoreWhole, leaveStoreBehind, openStore, setFollowed, setStoreGap, setStoreMark } from "./env.js";
import { idKey, seqKey } from "./keys.js";
import type { PageArgs, PageData, PageRead } from "./pages.js";
import { StoreReader, createReader } from "./reader.js";
import { FLAG_CHECKED, decodeRecord } from "./record.js";
import { RestoreResult, RestoreTarget, restoreToMySQL } from "./restore.js";
import { areWordsReady, indexWords } from "./words.js";
import { deleteStoredEvents, purgeVanished, putEvent, putEvents, setChecked, sweepExpired } from "./write.js";
import { compareAnswers, getFilterClass, getReqClass, percentile } from "./compare.js";

const STORAGE_MODES: RelayStorage[] = ["mysql", "shadow", "lmdb", "lmdb-only"];

// Shadow queries never queue: a sampled REQ that finds these busy is skipped.
const SHADOW_MAX_RUNNING = 2;
const SHADOW_BUDGET_MS = 4000;
const LATENCY_SAMPLES = 2000;
const STATS_LOG_MS = 10 * 60 * 1000;
const FREE_SPACE_CHECK_MS = 60 * 1000;
const FILTER_SAMPLE_MAX_BYTES = 50 * 1024 * 1024;
// Events MySQL has and the store could not take, waiting to be tried again.
const MISSED_MAX = 5000;
const DELETE_RETRY_MS = [1000, 5000, 30000];
// The words of the events from before there was a search by words: a little at a time, so
// nobody notices.
const WORDS_STEP_MS = 20;
const WORDS_PAUSE_MS = 80;
const WORDS_CHECK_MS = 60 * 1000;

let store: StoreEnv | null = null;
let storeOnly = false;
let reader: StoreReader | null = null;

interface ShadowStats {
	compared: number;
	equal: number;
	explained: number;
	unexplained: number;
	failed: number;
	// Compared, but the store ran out of time.
	slow: number;
	servedMs: number[];
	storeMs: number[];
}

const stats: Map<string, ShadowStats> = new Map();
const counters = { puts: 0, putErrors: 0, refused: 0, deletes: 0, skippedBusy: 0, unexplained: 0, compared: 0 };
let shadowRunning = 0;

/**
 * The engine relay events live in (relay.storage). Anything unknown is "mysql".
 */
const getRelayStorage = (): RelayStorage => {
	const storage = getConfig(null, ["relay", "storage"]);
	return STORAGE_MODES.includes(storage) ? storage : "mysql";
};

const getStorePath = (): string => path.resolve(String(getConfig(null, ["relay", "lmdb", "path"]) || "data/relay-lmdb"));

/**
 * The LMDB store of this process, null while relay.storage is "mysql" or if it failed to open.
 */
const getRelayStore = (): StoreEnv | null => store;

// The relay goes on without the store: whoever opens it later has to know it is out of date.
const leaveBehind = (reason: string): void => {
	try {
		if (leaveStoreBehind(getStorePath(), reason)) logger.warn(`leaveBehind - The LMDB store does not follow the relay (${reason}), opened like this it will need a new import`);
	} catch (error) {
		logger.error(`leaveBehind - Error leaving a note in the LMDB store: ${error}`);
	}
};

const markStoreGap = (reason: string): void => {
	if (store == null) return;
	if (storeOnly) {
		logger.error(`markStoreGap - ${reason}`);
		return;
	}
	try {
		if (getStoreMark(store, GAP_MARK) != null) return;
		setStoreGap(store, reason);
		logger.error(`markStoreGap - The LMDB store is out of date (${reason}), it is not served until everything is imported again`);
	} catch (error) {
		logger.error(`markStoreGap - Error marking the LMDB store as out of date: ${error}`);
		leaveBehind(reason);
	}
};

// Tells whether MySQL took events between two times (seconds), null when it can't be known.
type ReceivedBetween = (from: number, to: number) => Promise<boolean | null>;

// Until this is true nothing is served from the store: MySQL may have moved on without it
// (an older version, a period with relay.storage = "mysql").
let followChecked = false;
let followCheck: Promise<void> = Promise.resolve();
const isFollowChecked = (): boolean => followChecked;
const checkFollowed = async (receivedBetween: ReceivedBetween, startedAt: number): Promise<void> => {
	if (store == null) return;
	try {
		if (isStoreWhole(store)) {
			const followed = getFollowed(store);
			const missed = followed == 0 ? true : await receivedBetween(followed + FOLLOWED_GRACE_SECONDS, startedAt);
			if (missed == null) {
				setTimeout(() => checkFollowed(receivedBetween, startedAt), 30 * 1000).unref();
				return;
			}
			if (missed) markStoreGap(followed == 0 ? "no record of when it last followed the relay" : `MySQL took events after ${new Date(followed * 1000).toISOString()} without it`);
		}
		followChecked = true;
		if (store != null) await setFollowed(store, Math.floor(Date.now() / 1000));
	} catch (error) {
		logger.error(`checkFollowed - Error checking the LMDB store: ${error}`);
		setTimeout(() => checkFollowed(receivedBetween, startedAt), 30 * 1000).unref();
	}
};

// When the process before this one stopped following: what it left unwritten is around there.
let followedAtStart = 0;

/**
 * After a start: writes to MySQL the events only the store has (see restore.ts), and goes on
 * with the requests to vanish that were interrupted. Tried again every minute until it works.
 * @param target - MySQL.
 * @param vanish - Removes from MySQL what a pubkey left, -1 when it could not.
 */
const recoverFromStore = async (target: RestoreTarget, vanish: (pubkey: string, until: number, tenantid?: number) => Promise<number>): Promise<RestoreResult | null> => {
	if (store == null) return null;
	const result = followedAtStart > 0 && !storeOnly ? await restoreToMySQL(store, followedAtStart, target) : { status: "success", message: "", checked: 0, restored: 0 } as RestoreResult;
	if (result.restored > 0) logger.warn(`recoverFromStore - ${result.restored} events were only in the LMDB store, written to MySQL`);
	if (result.status == "error") {
		logger.error(`recoverFromStore - ${result.message}, trying again in a minute`);
		setTimeout(() => { recoverFromStore(target, vanish).catch(() => {}); }, 60 * 1000).unref();
		return result;
	}
	for (const { scope, pubkey, until } of getPendingVanishes(store)) {
		logger.warn(`recoverFromStore - Going on with the request to vanish of ${pubkey}`);
		shadowVanishPubkey(pubkey, until, scope, vanish(pubkey, until, scope != 0 ? scope : undefined));
	}
	return result;
};

/**
 * Whether the LMDB store is on its own: MySQL doesn't have its events and can't answer for it.
 * Also when it had to be and could not be opened, so nothing is written where nobody reads it.
 */
const isStoreOnly = (): boolean => storeOnly;

/**
 * Leaves MySQL behind with relay.storage = "lmdb-only", as soon as the store has all it had.
 */
const startStoreOnly = async (): Promise<boolean> => {
	if (storeOnly) return true;
	await followCheck;
	if (store == null || getRelayStorage() != "lmdb-only" || !isImportDone() || missed.size > 0) return false;
	if (!await setStoreMark(store, ONLY_MARK, new Date().toISOString())) return false;
	storeOnly = true;
	logger.info(`startStoreOnly - The relay goes on with LMDB alone, ${getStoreCount(store)} events`);
	return true;
};

/**
 * Whether the store has an event. False without a store.
 */
const isInRelayStore = (id: string): boolean => {
	try {
		return store != null && store.id.get(idKey(id)) != undefined;
	} catch {
		return false;
	}
};

/**
 * Indexes the words of the events that don't have them, and looks again every minute: an
 * import that starts over leaves them all to do.
 * @param started - When it began with the ones it is on, 0 when there were none.
 */
const followWordIndex = async (started: number = 0): Promise<void> => {
	if (store == null) return;
	let wait = WORDS_CHECK_MS;
	try {
		if (!areWordsReady(store) && hasFreeSpace()) {
			if (started == 0) {
				started = Date.now();
				logger.info("followWordIndex - Indexing the words of the older events for the searches");
			}
			const done = await indexWords(store, WORDS_STEP_MS);
			if (done == null) logger.error("followWordIndex - Error indexing the words of the older events, trying again in a minute");
			else if (!done) wait = WORDS_PAUSE_MS;
			else logger.info(`followWordIndex - Words indexed in ${Math.round((Date.now() - started) / 1000)} seconds`);
			if (done) started = 0;
		}
	} catch (error) {
		logger.error(`followWordIndex - Error reading the word index: ${error}`);
	}
	setTimeout(() => { followWordIndex(started).catch(() => {}); }, wait).unref();
};

/**
 * Opens the LMDB store for writing and starts the reader worker. With relay.storage = "mysql"
 * it only leaves a note next to a store that already exists: from here on it is out of date.
 * A store that fails to open only costs the shadow: the relay goes on as before.
 * @param receivedBetween - Asks MySQL whether it took events the store may not have.
 * @returns Whether the store is open.
 */
const initRelayStore = (receivedBetween: ReceivedBetween = async () => false): boolean => {

	if (store != null) return true;
	if (!isModuleEnabled("relay", "")) return false;
	if (getRelayStorage() == "mysql") {
		leaveBehind("relay.storage was mysql");
		return false;
	}

	const opened = openStore(getStorePath(), { pageSize: Number(getConfig(null, ["relay", "lmdb", "pageSize"])) || undefined });
	if (opened.store == null && getRelayStorage() == "lmdb-only") {
		storeOnly = true;
		logger.error(`initRelayStore - Can't open the LMDB store, the relay has no events to serve and takes none: ${opened.message}`);
		return false;
	}
	if (opened.store == null) {
		logger.error(`initRelayStore - Can't open the LMDB store, the relay goes on without it: ${opened.message}`);
		leaveBehind("the store could not be opened");
		return false;
	}
	store = opened.store;
	followedAtStart = getFollowed(store);

	storeOnly = isOnlyCopy(store) && getRelayStorage() != "shadow";
	if (isOnlyCopy(store) && getRelayStorage() != "lmdb-only") logger.warn(`initRelayStore - The LMDB store has run alone since ${getStoreMark(store, ONLY_MARK)}, MySQL doesn't have those events${storeOnly ? " and doesn't get the new ones" : ""}`);

	try {
		reader = createReader(getRelayStorage() == "shadow" ? 0 : Math.max(2, Number(getConfig(null, ["relay", "workers"])) || 2));
	} catch (error) {
		logger.error(`initRelayStore - Can't start the store reader, nothing will be compared: ${error}`);
	}

	// NIP-40: the store removes expired events itself, events older than the memory
	// horizon never reach the current engine's own expiry.
	setInterval(async () => {
		if (store == null) return;
		const removed = await sweepExpired(store);
		if (removed < 0) logger.error("initRelayStore - Error removing expired events from the LMDB store");
		else if (removed > 0) logger.debug(`initRelayStore - Removed ${removed} expired events from the LMDB store`);
	}, 60 * 1000).unref();

	setInterval(async () => {
		if (store == null || !followChecked) return;
		try {
			await retryMissed();
			if (store != null) await setFollowed(store, Math.floor(Date.now() / 1000));
			await startStoreOnly();
		} catch (error) {
			logger.error(`initRelayStore - Error writing to the LMDB store: ${error}`);
		}
	}, 60 * 1000).unref();
	if (storeOnly) followChecked = true;
	else followCheck = checkFollowed(receivedBetween, Math.floor(Date.now() / 1000));

	followWordIndex().catch(() => {});

	setInterval(logShadowStats, STATS_LOG_MS).unref();

	// Sizes logged by lib/diagnostics.ts. Registered here so the default storage adds none.
	registerGauge("relay.store.events", () => store != null ? getStoreCount(store) : 0);
	registerGauge("relay.store.puts", () => counters.puts);
	registerGauge("relay.store.putErrors", () => counters.putErrors);
	registerGauge("relay.store.refused", () => counters.refused);
	registerGauge("relay.store.deletes", () => counters.deletes);
	registerGauge("relay.store.compared", () => counters.compared);
	registerGauge("relay.store.unexplained", () => counters.unexplained);
	registerGauge("relay.store.skippedBusy", () => counters.skippedBusy);

	logger.info(`initRelayStore - LMDB store open at ${store.path} (${getRelayStorage()}), ${getStoreCount(store)} events, import ${isStoreWhole(store) ? "done" : `pending${getStoreMark(store, GAP_MARK) != null ? `, out of date: ${getStoreMark(store, GAP_MARK)}` : ""}`}`);
	return true;
};

/**
 * Stops the reader worker and closes the LMDB store.
 */
const closeRelayStore = async (): Promise<void> => {
	try {
		if (reader != null) await reader.close();
		if (store != null) {
			await retryMissed();
			if (followChecked) await setFollowed(store, Math.floor(Date.now() / 1000));
			await closeStore(store);
		}
	} catch (error) {
		logger.error(`closeRelayStore - Error closing the LMDB store: ${error}`);
	}
	reader = null;
	store = null;
	followChecked = false;
};

// The store is only comparable once the import has brought in what MySQL already had. Read
// every time (two lookups in a tiny table): another process may be importing again.
const isImportDone = (): boolean => {
	if (store == null || !followChecked) return false;
	try {
		return isStoreWhole(store);
	} catch (error) {
		logger.error(`isImportDone - Error reading the import mark: ${error}`);
		return false;
	}
};

// LMDB has no quota: below relay.lmdb.minFreeMB the store stops taking events instead of
// filling the disk the rest of the server lives on.
let freeSpaceOk = true;
let freeSpaceChecked = 0;
const hasFreeSpace = (): boolean => {
	if (store == null) return false;
	if (Date.now() - freeSpaceChecked < FREE_SPACE_CHECK_MS) return freeSpaceOk;
	freeSpaceChecked = Date.now();
	try {
		const minFreeMB = Number(getConfig(null, ["relay", "lmdb", "minFreeMB"])) || 0;
		const disk = fs.statfsSync(store.path);
		const freeMB = (disk.bavail * disk.bsize) / 1048576;
		const ok = minFreeMB <= 0 || freeMB >= minFreeMB;
		if (!ok && freeSpaceOk) logger.error(`hasFreeSpace - ${Math.round(freeMB)} MB free, under relay.lmdb.minFreeMB (${minFreeMB}): the LMDB store stops taking events`);
		if (ok && !freeSpaceOk) logger.info(`hasFreeSpace - ${Math.round(freeMB)} MB free again, the LMDB store takes events`);
		freeSpaceOk = ok;
	} catch (error) {
		logger.error(`hasFreeSpace - Error reading the free space of ${store.path}: ${error}`);
	}
	return freeSpaceOk;
};

/**
 * Scope of the events a tenant receives: its id when it runs isolated, 0 otherwise.
 * @param tenantid - The tenant (domain) id.
 */
const getTenantScope = (tenantid: number): number => {
	const tenant = getTenants().find(t => Number(t.id) == tenantid);
	return tenant && getConfig(tenant.domain, ["relay", "isolated"]) === true ? tenantid : 0;
};

/**
 * The tenants that run isolated: their events are not for the readers of the others.
 */
const getIsolatedTenants = (): number[] =>
	getTenants().filter(tenant => getConfig(tenant.domain, ["relay", "isolated"]) === true).map(tenant => Number(tenant.id));

/**
 * Whether clients are answered from the LMDB store: relay.storage = "lmdb", the store open
 * and everything MySQL had already in it.
 */
const isServingFromStore = (): boolean =>
	store != null && reader != null && ["lmdb", "lmdb-only"].includes(getRelayStorage()) && isImportDone();

// Events MySQL keeps and the store could not take (disk low, a failed transaction). They are
// tried again every minute; the note stays while there are any, in case the process dies.
const missed: Map<string, MetadataEvent> = new Map();
const keepMissed = (events: MetadataEvent[]): void => {
	if (missed.size == 0) leaveBehind("events waiting to be written to it");
	for (const event of events) missed.set(event.id, event);
	if (missed.size <= MISSED_MAX) return;
	missed.clear();
	markStoreGap("too many events could not be written to it");
};

const retryMissed = async (): Promise<void> => {
	if (store == null || missed.size == 0 || !hasFreeSpace()) return;
	const events = Array.from(missed.values());
	missed.clear();
	if (!await shadowPutEvents(events, undefined, true)) return;
	if (missed.size == 0) catchUpStore(store.path);
};

/**
 * Writes to the LMDB store the events the relay has accepted. Never throws: in shadow mode
 * nobody waits for it.
 * @param events - Accepted events, content not compressed.
 * @param scope - Scope they were received in. Left out, each event takes its tenant's.
 * @param stored - MySQL has them already, whatever happens here. They may have been deleted
 * since they were accepted, so the store checks its tombstones.
 * @param onRefused - Told of each event the rules of the store leave out, and why: superseded,
 * deleted, vanished or expired.
 * @returns False when the store is open and could not take some event.
 */
const shadowPutEvents = async (events: MetadataEvent[], scope?: number, stored: boolean = false, onRefused?: (event: MetadataEvent, reason: string) => void): Promise<boolean> => {

	if (store == null || events.length == 0) return true;

	// Not taken: refused to the client when the store is the one serving, unless MySQL has it.
	const notTaken = (lost: MetadataEvent[]): void => {
		if (stored || !isServingFromStore()) keepMissed(lost);
	};

	// Deletions free space, they go through even with the disk low.
	if (!hasFreeSpace() && events.some(event => event.kind != 5 && event.kind != 62)) {
		notTaken(events);
		return false;
	}

	const target = store;
	// Serving, the store has the last word: what it deleted or replaced doesn't come back
	// because MySQL lost track of it.
	const enforce = stored || isServingFromStore();

	// One transaction per scope.
	const byScope = new Map<number, MetadataEvent[]>();
	for (const event of events) {
		const eventScope = scope ?? getTenantScope(event.tenantid);
		const group = byScope.get(eventScope);
		if (group) group.push(event); else byScope.set(eventScope, [event]);
	}

	const written = await Promise.all([...byScope].map(([eventScope, group]) =>
		putEvents(target, group, { scope: eventScope, enforce, carryOut: true, trackVanish: !stored }).then(results => {
			let ok = true;
			// Nothing of the group was written. A single event refused is one the store can't encode.
			if (results.some(result => result.message.startsWith("transaction failed"))) notTaken(group);
			results.forEach((result, index) => {
				if (result.status != "success") {
					ok = false;
					counters.putErrors++;
					logger.error(`shadowPutEvents - Error storing event ${group[index].id}: ${result.message}`);
					return;
				}
				if (result.stored) {
					counters.puts++;
					return;
				}
				// The current engine took an event the store can't hold.
				if (result.message != "duplicate" && result.message != "ephemeral") {
					counters.refused++;
					onRefused?.(group[index], result.message);
					logger.debug(`shadowPutEvents - Event ${group[index].id} not stored: ${result.message}`);
				}
			});
			return ok;
		}).catch(error => {
			counters.putErrors++;
			logger.error(`shadowPutEvents - Error storing ${group.length} events: ${error}`);
			notTaken(group);
			return false;
		})));
	return written.every(ok => ok);
};

/**
 * Stores an event a client sent, with the store alone: its rules say whether it is taken.
 * @param scope - Scope it was received in.
 */
const acceptEvent = async (event: MetadataEvent, scope: number): Promise<StoreWriteResult> => {
	const refuse = (message: string): StoreWriteResult => ({ status: "error", message, stored: false, seq: 0, replaced: 0, deleted: 0 });
	if (store == null) return refuse("the store is not open");
	// Deletions free space.
	if (!hasFreeSpace() && event.kind != 5 && event.kind != 62) return refuse("no space left");
	const result = await putEvent(store, event, { scope, enforce: true, carryOut: true, trackVanish: true });
	if (result.status == "error") {
		counters.putErrors++;
		logger.error(`acceptEvent - Error storing event ${event.id}: ${result.message}`);
	} else if (result.stored) counters.puts++;
	else if (result.message != "duplicate") counters.refused++;
	return result;
};

/**
 * Some events as the store has them, with what it knows of each. The ones it lacks are left out.
 */
const readStoredEvents = (ids: string[]): { event: MetadataEvent, checked: boolean, receivedAt: number }[] => {
	const target = store;
	if (target == null) return [];
	return ids.flatMap(id => {
		const pointer = target.id.get(idKey(id));
		const value = pointer == undefined ? undefined : target.ev.get(seqKey(pointer.readUIntBE(4, 6)));
		if (value == undefined) return [];
		const record = decodeRecord(value);
		return [{ event: { ...JSON.parse(record.json), tenantid: record.tenantid, metadata: record.metadata } as MetadataEvent, checked: (record.flags & FLAG_CHECKED) != 0, receivedAt: record.received_at }];
	});
};

/**
 * Follows the current engine: removes from the LMDB store the events it has deleted. Returns
 * at once.
 * @param ids - Ids of the deleted events.
 */
const shadowDeleteEvents = (ids: string[]): void => {

	if (store == null || ids.length == 0) return;
	if (missed.size > 0) ids.forEach(id => missed.delete(id));

	(async () => {
		// Once is not enough to give the store up: a gap means importing everything again.
		for (const wait of DELETE_RETRY_MS) {
			if (store == null) return;
			const deleted = await deleteStoredEvents(store, ids);
			if (deleted >= 0) {
				counters.deletes += deleted;
				return;
			}
			logger.warn(`shadowDeleteEvents - ${ids.length} events could not be deleted, trying again in ${wait / 1000}s`);
			await new Promise(resolve => setTimeout(resolve, wait).unref());
		}
		if (store != null && await deleteStoredEvents(store, ids) < 0) markStoreGap("a deletion failed");
	})().catch(error => {
		logger.error(`shadowDeleteEvents - Error deleting ${ids.length} events: ${error}`);
	});
};

/**
 * Follows the "reviewed" mark an admin gives an event.
 * @returns False when the store could not take it.
 */
const shadowCheckEvents = async (ids: string[], checked: boolean): Promise<boolean> =>
	store == null || ids.length == 0 || await setChecked(store, ids, checked) >= 0;

/**
 * NIP-62: removes from the LMDB store what a pubkey left behind, without waiting for MySQL.
 * Returns at once.
 * @param pubkey - The pubkey that asked to vanish.
 * @param until - created_at of the request.
 * @param scope - Scope it was received in.
 * @param inMySQL - The same in MySQL, -1 when it could not. The request stays marked as pending
 * until both are done, and the next start goes on with it.
 */
const shadowVanishPubkey = (pubkey: string, until: number, scope: number, inMySQL: Promise<number> = Promise.resolve(0)): void => {

	if (store == null) return;
	const target = store;

	Promise.all([purgeVanished(target, scope, pubkey, until), inMySQL]).then(async ([removed, deleted]) => {
		if (removed > 0) counters.deletes += removed;
		if (removed >= 0 && deleted >= 0) await clearVanishPending(target, scope, pubkey, until);
		else logger.error(`shadowVanishPubkey - The request to vanish of ${pubkey} is not finished, the next start goes on with it`);
	}).catch(error => {
		logger.error(`shadowVanishPubkey - Error removing the events of ${pubkey}: ${error}`);
	});
};

const getStats = (reqClass: string): ShadowStats => {
	let entry = stats.get(reqClass);
	if (!entry) {
		entry = { compared: 0, equal: 0, explained: 0, unexplained: 0, failed: 0, slow: 0, servedMs: [], storeMs: [] };
		stats.set(reqClass, entry);
	}
	return entry;
};

const pushLatency = (list: number[], ms: number): void => {
	list.push(ms);
	if (list.length > LATENCY_SAMPLES) list.shift();
};

/**
 * Runs a REQ against the LMDB store.
 * @param isCurrent - Whether the client still waits for it.
 * @returns The store's answer ("busy" and "dropped" bring no events), null when there is no
 * store or the worker failed.
 */
const queryRelayStore = async (filters: Filter[], maxLimit: number, options: StoreQueryOptions = {}, isCurrent?: () => boolean): Promise<StoreQueryResult | null> => {
	if (store == null || reader == null) return null;
	try {
		const maxCursors = Number(getConfig(null, ["relay", "lmdb", "maxCursors"])) || undefined;
		const answer = await reader.run<StoreQueryResult>("_queryStore", [store.path, JSON.parse(JSON.stringify(filters)), maxLimit], { maxCursors, ...options }, isCurrent);
		return typeof answer != "string" ? answer : { status: answer, message: answer, events: [], more: false, complete: false, timedOut: false, plans: [], scanned: 0, ms: 0 };
	} catch (error) {
		logger.error(`queryRelayStore - Error: ${error instanceof Error ? error.message : String(error)}`);
		return null;
	}
};

/**
 * Shadow comparison of a served REQ. A sample (relay.lmdb.shadowSample) of the REQs, all
 * but searches, is run against it once the client has its events; differences and both
 * latencies are logged. Returns at once and never fails the caller.
 * @param filters - The client's filters.
 * @param maxLimit - The max_limit they were served with.
 * @param tenantid - Tenant filter of an isolated tenant.
 * @param served - What the client was sent.
 * @param servedMs - How long it took.
 * @param getVisibility - What this client may see, for the store to hide the same. Only
 * called for the REQs that are compared.
 */
const shadowCompareReq = (filters: Filter[], maxLimit: number, tenantid: number | undefined, served: StoredEventsResult, servedMs: number, getVisibility?: () => StoreQueryOptions): void => {

	if (store == null || reader == null) return;

	const reqClass = getReqClass(filters);
	if (reqClass == "search") return;

	const sample = Number(getConfig(null, ["relay", "lmdb", "shadowSample"])) || 0;
	if (sample <= 0 || Math.random() >= sample) return;
	if (!isImportDone()) return;

	if (shadowRunning >= SHADOW_MAX_RUNNING) {
		counters.skippedBusy++;
		return;
	}
	shadowRunning++;

	// Taken now: the caller goes on using its list.
	served = { ...served, events: served.events.slice() };
	const visibility = getVisibility ? getVisibility() : {};

	(async () => {
		const entry = getStats(reqClass);
		const result = await queryRelayStore(filters, maxLimit, { ...visibility, tenantid, budgetMs: SHADOW_BUDGET_MS });
		if (result == null || result.status != "success") {
			entry.failed++;
			if (result != null) logger.warn(`shadowCompareReq - The LMDB store did not answer (${result.status}: ${result.message}) | class ${reqClass} | filters ${JSON.stringify(filters).slice(0, 500)}`);
			return;
		}

		entry.compared++;
		counters.compared++;
		if (result.timedOut) entry.slow++;
		pushLatency(entry.servedMs, servedMs);
		pushLatency(entry.storeMs, result.ms);

		const difference = compareAnswers(served, result, Math.floor(Date.now() / 1000));
		if (difference.equal) {
			entry.equal++;
			return;
		}
		const detail = `class ${reqClass} | plan ${result.plans.join(",")} | served ${served.events.length} in ${servedMs}ms, lmdb ${result.events.length} in ${result.ms}ms | missing ${difference.missing.slice(0, 5).join(",") || "-"} | extra ${difference.extra.slice(0, 5).join(",") || "-"} | filters ${JSON.stringify(filters).slice(0, 500)}`;
		if (difference.explained) {
			entry.explained++;
			logger.debug(`shadowCompareReq - Difference (${difference.reasons.join(", ")}) | ${detail}`);
			return;
		}
		entry.unexplained++;
		counters.unexplained++;
		logger.warn(`shadowCompareReq - Unexplained difference | ${detail}`);
	})().catch(error => {
		logger.error(`shadowCompareReq - Error comparing: ${error}`);
	}).finally(() => {
		shadowRunning--;
	});
};

/**
 * The records of a filter (COUNT, negentropy) from the LMDB store.
 * @param isCurrent - Whether the client still waits for it.
 * @returns The store's answer, null when there is no store or the worker failed.
 */
const collectRelayStore = async (filter: Filter, maxRecords: number, options: StoreQueryOptions = {}, isCurrent?: () => boolean): Promise<StoreRecordsResult | null> => {
	if (store == null || reader == null) return null;
	try {
		const maxCursors = Number(getConfig(null, ["relay", "lmdb", "maxCursors"])) || undefined;
		const answer = await reader.run<StoreRecordsResult>("_collectStore", [store.path, JSON.parse(JSON.stringify(filter)), maxRecords], { maxCursors, ...options }, isCurrent);
		return typeof answer != "string" ? answer : { status: answer, message: answer, records: [], tooBig: false, complete: false, timedOut: false, plan: "none", indexOnly: false, scanned: 0, ms: 0 };
	} catch (error) {
		logger.error(`collectRelayStore - Error: ${error instanceof Error ? error.message : String(error)}`);
		return null;
	}
};

/**
 * What a web page asks the LMDB store (see pages.ts).
 * @returns The answer, null when the store could not give it whole.
 */
const readRelayStore = async <K extends PageRead>(read: K, args: PageArgs<K>, budgetMs: number = 4000): Promise<PageData<K> | null> => {
	if (store == null || reader == null) return null;
	try {
		const answer = await reader.readPage<StorePageResult<PageData<K>>>([store.path, read, args], budgetMs);
		if (typeof answer != "string" && answer.status == "success") return answer.data;
		logger.warn(`readRelayStore - The LMDB store did not answer ${read}: ${typeof answer == "string" ? answer : answer.message}`);
	} catch (error) {
		logger.error(`readRelayStore - Error: ${error instanceof Error ? error.message : String(error)}`);
	}
	return null;
};

/**
 * Shadow comparison of the record set behind a COUNT or a NEG-OPEN: the same sample and
 * rules as shadowCompareReq, under the classes "records:...". Returns at once.
 * @param filter - The client's filter.
 * @param maxRecords - The cap it was collected with.
 * @param tenantid - Tenant filter of an isolated tenant.
 * @param servedIds - Ids the current engine collected, null when it stopped at the cap.
 * @param servedMs - How long it took.
 * @param getHidden - The hidden lists, for the store to leave the same out.
 */
const shadowCompareRecords = (filter: Filter, maxRecords: number, tenantid: number | undefined, servedIds: string[] | null, servedMs: number, getHidden?: () => StoreQueryOptions): void => {

	if (store == null || reader == null) return;

	const sample = Number(getConfig(null, ["relay", "lmdb", "shadowSample"])) || 0;
	if (sample <= 0 || Math.random() >= sample) return;
	if (!isImportDone()) return;

	if (shadowRunning >= SHADOW_MAX_RUNNING) {
		counters.skippedBusy++;
		return;
	}
	shadowRunning++;

	const reqClass = `records:${getFilterClass(filter)}`;
	const hidden = getHidden ? getHidden() : {};

	(async () => {
		const entry = getStats(reqClass);
		const result = await collectRelayStore(filter, maxRecords, { ...hidden, tenantid, budgetMs: SHADOW_BUDGET_MS });
		if (result == null || result.status != "success") {
			entry.failed++;
			if (result != null) logger.warn(`shadowCompareRecords - The LMDB store did not answer (${result.status}: ${result.message}) | class ${reqClass} | filter ${JSON.stringify(filter).slice(0, 500)}`);
			return;
		}

		entry.compared++;
		counters.compared++;
		if (result.timedOut) entry.slow++;
		pushLatency(entry.servedMs, servedMs);
		pushLatency(entry.storeMs, result.ms);

		if (servedIds == null && result.tooBig) {
			entry.equal++;
			return;
		}
		const served = new Set(servedIds ?? []);
		const stored = new Set(result.records.map(record => record.id));
		const missing = Array.from(served).filter(id => !stored.has(id));
		const extra = Array.from(stored).filter(id => !served.has(id));
		if (servedIds != null && !result.tooBig && missing.length == 0 && extra.length == 0) {
			entry.equal++;
			return;
		}
		const detail = `class ${reqClass} | plan ${result.plan}${result.indexOnly ? " (index only)" : ""} | served ${servedIds == null ? "too big" : served.size} in ${servedMs}ms, lmdb ${result.tooBig ? "too big" : stored.size} in ${result.ms}ms | missing ${missing.length} ${missing.slice(0, 5).join(",")} | extra ${extra.length} ${extra.slice(0, 5).join(",")} | filter ${JSON.stringify(filter).slice(0, 500)}`;
		// The store ran out of time: nothing to conclude.
		if (!result.complete && !result.tooBig) {
			entry.explained++;
			logger.debug(`shadowCompareRecords - Difference (store-incomplete) | ${detail}`);
			return;
		}
		entry.unexplained++;
		counters.unexplained++;
		logger.warn(`shadowCompareRecords - Unexplained difference | ${detail}`);
	})().catch(error => {
		logger.error(`shadowCompareRecords - Error comparing: ${error}`);
	}).finally(() => {
		shadowRunning--;
	});
};

const logShadowStats = (): void => {
	for (const [reqClass, entry] of stats) {
		if (entry.compared == 0 && entry.failed == 0) continue;
		logger.info(`shadowStats - class ${reqClass} | compared ${entry.compared}, equal ${entry.equal}, explained ${entry.explained}, unexplained ${entry.unexplained}, failed ${entry.failed}, out of time ${entry.slow}` +
			` | served p50 ${percentile(entry.servedMs, 0.5)}ms p99 ${percentile(entry.servedMs, 0.99)}ms | lmdb p50 ${percentile(entry.storeMs, 0.5)}ms p99 ${percentile(entry.storeMs, 0.99)}ms`);
	}
};

/**
 * Totals of the shadow comparison per class of REQ, for tools and tests.
 */
const getShadowStats = (): { [reqClass: string]: ShadowStats } => Object.fromEntries(stats);

// Debug switch (relay.lmdb.filterSample): a fraction of the REQ filters, without anything
// about the client, goes to logs/relay-filters.ndjson to replay as a benchmark elsewhere.
let filterSampleBytes = -1;
const sampleReqFilters = (filters: Filter[]): void => {

	const sample = Number(getConfig(null, ["relay", "lmdb", "filterSample"])) || 0;
	if (sample <= 0 || Math.random() >= sample) return;

	try {
		const file = path.join(String(getConfig(null, ["logger", "logPath"]) || "logs/"), "relay-filters.ndjson");
		if (filterSampleBytes < 0) filterSampleBytes = fs.existsSync(file) ? fs.statSync(file).size : 0;
		if (filterSampleBytes >= FILTER_SAMPLE_MAX_BYTES) return;
		const line = JSON.stringify({ t: Math.floor(Date.now() / 1000), filters }) + "\n";
		filterSampleBytes += Buffer.byteLength(line);
		fs.appendFile(file, line, () => {});
	} catch (error) {
		logger.error(`sampleReqFilters - Error writing the filter sample: ${error}`);
	}
};

export { isStoreOnly, startStoreOnly, acceptEvent, readStoredEvents, isFollowChecked, recoverFromStore, isInRelayStore, isServingFromStore, getRelayStorage, getStorePath, getRelayStore, initRelayStore, closeRelayStore, getTenantScope, getIsolatedTenants, shadowPutEvents, shadowDeleteEvents, shadowVanishPubkey, shadowCheckEvents, readRelayStore, queryRelayStore, collectRelayStore, shadowCompareReq, shadowCompareRecords, getShadowStats, sampleReqFilters };
