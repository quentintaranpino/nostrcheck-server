// The record sets that NIP-45 COUNT and NIP-77 NEG-OPEN answer from.

import WebSocket from "ws";
import { Filter, matchFilter } from "nostr-tools";

import { CollectedRecords, EventRecords, ExtendedWebSocket, MetadataEvent, eventStore } from "../../interfaces/relay.js";
import { StoreQueryOptions } from "../../interfaces/relaystore.js";
import { getArchivedIdsDB, isArchiveFilterSelective } from "./database.js";
import { getRelayBans, isRelayHidden } from "./bans.js";
import { collectRelayStore, getIsolatedTenants, isServingFromStore, shadowCompareRecords } from "./store/shadow.js";
import { getConfig } from "../config/core.js";

const COLLECT_WAIT_MS = 5000;
// Pending maps are scanned whole; past this size they are left out (same cap as REQ).
const PENDING_SCAN_MAX = 20000;
const YIELD_EVERY = 50000;
// Direct messages and gift wraps are only served to their recipients, so they never take part.
const PRIVATE_KINDS = new Set([4, 14, 1059]);
const TAG_FILTER_UNTIL = 2 ** 32;

const tooBigReason = (maxRecords: number): string => `blocked: this query is too big, more than ${maxRecords} events. Narrow it with since and until`;

const isTagKey = (filter: Filter, key: string): boolean =>
	key.startsWith("#") && key.length == 2 && Array.isArray((filter as Record<string, unknown>)[key]);

/**
 * The (id, created_at, pubkey) of every event a filter matches, from memory, the pending maps
 * and MySQL, without the REQ limit. Shared by NIP-77 and NIP-45 COUNT.
 * @param socket - The client connection (tenant and IP).
 * @param filter - A validated NIP-01 filter.
 * @param maxRecords - Stops and reports tooBig past this many records.
 * @returns The records, or an error with a "blocked:" reason and, when the LMDB store ran out
 * of time, the ones it found.
 */
const collectRecords = async (socket: ExtendedWebSocket, filter: Filter, maxRecords: number): Promise<CollectedRecords> => {

	const started = Date.now();
	const isolatedId = getConfig(socket.reqInfo.domain, ["relay", "isolated"]) == true ? socket.reqInfo.domainId : undefined;
	const getHidden = (): StoreQueryOptions => ({ ...getRelayBans(), excludeTenants: getIsolatedTenants().filter(id => id != Number(socket.reqInfo.domainId)) });
	// relay.storage = "lmdb". A walk cut by its time budget is no record set, and the engine
	// below would not do it any faster.
	if (isServingFromStore() && !filter.search) {
		const answer = await collectRelayStore(filter, maxRecords, { ...getHidden(), tenantid: isolatedId, budgetMs: COLLECT_WAIT_MS }, () => socket.readyState == WebSocket.OPEN);
		if (answer?.status == "success" && answer.tooBig) return { error: tooBigReason(maxRecords), tooBig: true };
		if (answer?.status == "success" && answer.complete) return { records: answer.records };
		if (answer?.status == "success") return { error: "blocked: this query takes too long. Narrow it with since and until", partial: answer.records };
		if (answer?.status == "busy" || answer?.status == "dropped") return { error: "blocked: the relay is busy, try again later", partial: [] };
	}

	const collected = await collectServedRecords(socket, filter, maxRecords);

	// LMDB shadow: the same record set from the store. A "blocked:" refusal other than the
	// cap has nothing to compare.
	if ("records" in collected || collected.tooBig) {
		shadowCompareRecords(filter, maxRecords, isolatedId, "records" in collected ? collected.records.map(record => record.id) : null, Date.now() - started, getHidden);
	}
	return collected;
};

const collectServedRecords = async (socket: ExtendedWebSocket, filter: Filter, maxRecords: number): Promise<CollectedRecords> => {

	const tooBig = (): CollectedRecords => ({ error: tooBigReason(maxRecords), tooBig: true });

	if (filter.search) return { error: "blocked: search filters can't be synced" };

	const isIsolated = getConfig(socket.reqInfo.domain, ["relay", "isolated"]) == true;
	const tenantid = isIsolated ? socket.reqInfo.domainId : undefined;
	const horizon = eventStore.memoryHorizon || 0;
	const hasTags = Object.keys(filter).some(key => isTagKey(filter, key));
	const now = Math.floor(Date.now() / 1000);

	const records: EventRecords = [];
	const seen = new Set<string>();
	const add = (id: string, created_at: number, pubkey: string): boolean => {
		if (seen.has(id)) return true;
		seen.add(id);
		// Deleted but not yet removed by the worker.
		if (eventStore.pendingDelete?.has(id)) return true;
		records.push({ id, created_at, pubkey });
		return records.length <= maxRecords;
	};
	const isExpired = (event: MetadataEvent): boolean => {
		const tag = event.tags.find(t => t[0] == "expiration");
		return !!tag && Number(tag[1]) < now;
	};
	// Full events waiting to be written: pending (memory window) and pendingArchive (older).
	const addPending = (map: Map<string, MetadataEvent> | undefined): boolean => {
		if (!map || map.size == 0 || map.size > PENDING_SCAN_MAX) return true;
		for (const event of map.values()) {
			if (PRIVATE_KINDS.has(event.kind) || isRelayHidden(event) || isExpired(event)) continue;
			if (tenantid != undefined && event.tenantid != tenantid) continue;
			if (!matchFilter(filter, event)) continue;
			if (!add(event.id, event.created_at, event.pubkey)) return false;
		}
		return true;
	};

	const reachesPastHorizon = horizon > 0 && (filter.since == undefined || filter.since < horizon);
	const dbNeeded = hasTags || reachesPastHorizon;
	if (dbNeeded && !isArchiveFilterSelective(filter)) {
		const days = getConfig(socket.reqInfo.domain, ["relay", "memoryDays"]) || 90;
		return { error: `blocked: filters reaching back more than ${days} days need ids, authors or up to 20 tag values. Add since to sync recent events` };
	}

	if (!hasTags) {
		// Memory index: everything from the horizon on, including events not flushed yet.
		const ids = filter.ids?.length ? new Set(filter.ids) : null;
		const authors = filter.authors?.length ? new Set(filter.authors) : null;
		const kinds = filter.kinds?.length ? new Set(filter.kinds) : null;
		let scanned = 0;
		for (const entry of eventStore.eventIndex.values()) {
			if (++scanned % YIELD_EVERY == 0) await new Promise(resolve => setImmediate(resolve));
			if (ids && !ids.has(entry.id)) continue;
			if (authors && (!entry.pubkey || !authors.has(entry.pubkey))) continue;
			if (kinds && (entry.kind == undefined || !kinds.has(entry.kind))) continue;
			if (filter.since != undefined && entry.created_at < filter.since) continue;
			if (filter.until != undefined && entry.created_at > filter.until) continue;
			if (tenantid != undefined && entry.tenantid != tenantid) continue;
			if (entry.kind != undefined && PRIVATE_KINDS.has(entry.kind)) continue;
			if (entry.expiration != undefined && entry.expiration < now) continue;
			if (entry.pubkey && isRelayHidden({ id: entry.id, pubkey: entry.pubkey })) continue;
			if (!add(entry.id, entry.created_at, entry.pubkey || "")) return tooBig();
		}
	} else if (!addPending(eventStore.pending)) {
		return tooBig();
	}
	if (!addPending(eventStore.pendingArchive)) return tooBig();

	if (dbNeeded) {
		// Tag filters can't be answered from the index, so the DB covers every age for them.
		const createdBefore = hasTags ? TAG_FILTER_UNTIL : horizon;
		const rows = await getArchivedIdsDB(filter, createdBefore, maxRecords + 1 - records.length, tenantid, socket.reqInfo.ip, COLLECT_WAIT_MS);
		if (rows == null) return { error: "blocked: the relay is busy, try again later" };
		for (const row of rows) {
			if (isRelayHidden(row)) continue;
			if (!add(row.id, row.created_at, row.pubkey)) return tooBig();
		}
	}

	return { records };
};

export { collectRecords };
