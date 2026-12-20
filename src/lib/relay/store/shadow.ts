// relay.storage = "shadow": the relay keeps serving from memory chunks + MySQL, and the LMDB
// store follows. Accepted events and deletions are written to it as the current engine
// decides them, and a sample of the REQs (searches aside) is run against it to log
// differences and latencies. Nothing read from LMDB reaches a client.
//
// relay.storage = "lmdb": REQ, COUNT and negentropy are answered from the store once the
// import is done, and an event gets its OK when the store has it. MySQL keeps receiving
// everything, and answers when the store can't.
//
// With relay.storage = "mysql" (the default) every function here returns at once.

import fs from "fs";
import path from "path";
import { Filter } from "nostr-tools";
import workerpool from "workerpool";

import { logger } from "../../logger.js";
import { getConfig, getTenants, isModuleEnabled } from "../../config/core.js";
import { registerGauge } from "../../diagnostics.js";
import { MetadataEvent, StoredEventsResult } from "../../../interfaces/relay.js";
import { RelayStorage, StoreEnv, StoreQueryOptions, StoreQueryResult, StoreRecordsResult } from "../../../interfaces/relaystore.js";
import { IMPORT_DONE_MARK, closeStore, getStoreCount, getStoreMark, openStore } from "./env.js";
import { deleteStoredEvents, putEvents, sweepExpired } from "./write.js";
import { compareAnswers, getFilterClass, getReqClass, percentile } from "./compare.js";

const STORAGE_MODES: RelayStorage[] = ["mysql", "shadow", "lmdb", "lmdb-only"];

const workersDir = path.resolve("./dist/lib/relay/workers");

// Shadow queries never queue: a sampled REQ that finds these busy is skipped.
const SHADOW_MAX_RUNNING = 2;
const SHADOW_BUDGET_MS = 4000;
const LATENCY_SAMPLES = 2000;
const STATS_LOG_MS = 10 * 60 * 1000;
const FREE_SPACE_CHECK_MS = 60 * 1000;
const FILTER_SAMPLE_MAX_BYTES = 50 * 1024 * 1024;

let store: StoreEnv | null = null;
let queryPool: workerpool.Pool | null = null;

interface ShadowStats {
	compared: number;
	equal: number;
	explained: number;
	unexplained: number;
	failed: number;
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

/**
 * Opens the LMDB store for writing and starts the reader worker. Does nothing with
 * relay.storage = "mysql". A store that fails to open only costs the shadow: the relay
 * goes on as before.
 * @returns Whether the store is open.
 */
const initRelayStore = (): boolean => {

	if (store != null) return true;
	if (getRelayStorage() == "mysql" || !isModuleEnabled("relay", "")) return false;

	const opened = openStore(getStorePath(), { pageSize: Number(getConfig(null, ["relay", "lmdb", "pageSize"])) || undefined });
	if (opened.store == null) {
		logger.error(`initRelayStore - Can't open the LMDB store, the relay goes on without it: ${opened.message}`);
		return false;
	}
	store = opened.store;

	if (getRelayStorage() == "lmdb-only") logger.warn(`initRelayStore - relay.storage "lmdb-only" is not available yet, running as "lmdb"`);

	try {
		queryPool = workerpool.pool(path.join(workersDir, "storeQuery.js"), { maxWorkers: getRelayStorage() == "shadow" ? 1 : Math.max(2, Number(getConfig(null, ["relay", "workers"])) || 2) });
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

	logger.info(`initRelayStore - LMDB store open at ${store.path} (${getRelayStorage()}), ${getStoreCount(store)} events, import ${isImportDone() ? "done" : "pending"}`);
	return true;
};

/**
 * Stops the reader worker and closes the LMDB store.
 */
const closeRelayStore = async (): Promise<void> => {
	try {
		if (queryPool != null) await queryPool.terminate(true);
		if (store != null) await closeStore(store);
	} catch (error) {
		logger.error(`closeRelayStore - Error closing the LMDB store: ${error}`);
	}
	queryPool = null;
	store = null;
};

// The store is only comparable once the import has brought in what MySQL already had.
let importDone = false;
let importChecked = 0;
const isImportDone = (): boolean => {
	if (importDone || store == null) return importDone;
	if (Date.now() - importChecked < 60 * 1000) return false;
	importChecked = Date.now();
	try {
		importDone = getStoreMark(store, IMPORT_DONE_MARK) != null;
	} catch (error) {
		logger.error(`isImportDone - Error reading the import mark: ${error}`);
	}
	return importDone;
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
 * Whether clients are answered from the LMDB store: relay.storage = "lmdb", the store open
 * and everything MySQL had already in it.
 */
const isServingFromStore = (): boolean =>
	store != null && queryPool != null && ["lmdb", "lmdb-only"].includes(getRelayStorage()) && isImportDone();

/**
 * Writes to the LMDB store the events the relay has accepted. Never throws: in shadow mode
 * nobody waits for it.
 * @param events - Accepted events, content not compressed.
 * @param scope - Scope they were received in. Left out, each event takes its tenant's.
 * @returns False when the store is open and could not take some event.
 */
const shadowPutEvents = async (events: MetadataEvent[], scope?: number): Promise<boolean> => {

	if (store == null || events.length == 0) return true;
	if (!hasFreeSpace()) return false;

	const target = store;

	// One transaction per scope.
	const byScope = new Map<number, MetadataEvent[]>();
	for (const event of events) {
		const eventScope = scope ?? getTenantScope(event.tenantid);
		const group = byScope.get(eventScope);
		if (group) group.push(event); else byScope.set(eventScope, [event]);
	}

	const written = await Promise.all([...byScope].map(([eventScope, group]) =>
		putEvents(target, group, { scope: eventScope, enforce: false }).then(results => {
			let ok = true;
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
					logger.debug(`shadowPutEvents - Event ${group[index].id} not stored: ${result.message}`);
				}
			});
			return ok;
		}).catch(error => {
			counters.putErrors++;
			logger.error(`shadowPutEvents - Error storing ${group.length} events: ${error}`);
			return false;
		})));
	return written.every(ok => ok);
};

/**
 * Follows the current engine: removes from the LMDB store the events it has deleted. Returns
 * at once.
 * @param ids - Ids of the deleted events.
 */
const shadowDeleteEvents = (ids: string[]): void => {

	if (store == null || ids.length == 0) return;

	deleteStoredEvents(store, ids).then(deleted => {
		if (deleted < 0) logger.error(`shadowDeleteEvents - Error deleting ${ids.length} events`);
		else counters.deletes += deleted;
	}).catch(error => {
		logger.error(`shadowDeleteEvents - Error deleting ${ids.length} events: ${error}`);
	});
};

const getStats = (reqClass: string): ShadowStats => {
	let entry = stats.get(reqClass);
	if (!entry) {
		entry = { compared: 0, equal: 0, explained: 0, unexplained: 0, failed: 0, servedMs: [], storeMs: [] };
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
 * @returns The store's answer, null when there is no store or the worker failed.
 */
const queryRelayStore = async (filters: Filter[], maxLimit: number, options: StoreQueryOptions = {}): Promise<StoreQueryResult | null> => {
	if (store == null || queryPool == null) return null;
	try {
		const maxCursors = Number(getConfig(null, ["relay", "lmdb", "maxCursors"])) || undefined;
		return await queryPool.exec("_queryStore", [store.path, JSON.parse(JSON.stringify(filters)), maxLimit, { maxCursors, ...options }]);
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

	if (store == null || queryPool == null) return;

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
 * @returns The store's answer, null when there is no store or the worker failed.
 */
const collectRelayStore = async (filter: Filter, maxRecords: number, options: StoreQueryOptions = {}): Promise<StoreRecordsResult | null> => {
	if (store == null || queryPool == null) return null;
	try {
		const maxCursors = Number(getConfig(null, ["relay", "lmdb", "maxCursors"])) || undefined;
		return await queryPool.exec("_collectStore", [store.path, JSON.parse(JSON.stringify(filter)), maxRecords, { maxCursors, ...options }]);
	} catch (error) {
		logger.error(`collectRelayStore - Error: ${error instanceof Error ? error.message : String(error)}`);
		return null;
	}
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

	if (store == null || queryPool == null) return;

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
		logger.info(`shadowStats - class ${reqClass} | compared ${entry.compared}, equal ${entry.equal}, explained ${entry.explained}, unexplained ${entry.unexplained}, failed ${entry.failed}` +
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

export { isServingFromStore, getRelayStorage, getStorePath, getRelayStore, initRelayStore, closeRelayStore, getTenantScope, shadowPutEvents, shadowDeleteEvents, queryRelayStore, collectRelayStore, shadowCompareReq, shadowCompareRecords, getShadowStats, sampleReqFilters };
