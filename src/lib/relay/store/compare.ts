// Shadow mode: what a REQ got from the current engine against what the LMDB store answers.
// Pure functions, so the rules that call a difference "explained" can be tested.

import { Event, Filter } from "nostr-tools";

import { isAddressableKind, isReplaceableKind } from "./keys.js";
import { getExpiration } from "./record.js";

type FilterClass = "ids" | "authors+kinds" | "authors" | "other";

interface ShadowSide {
	events: Event[];
	more: boolean;
	complete: boolean;
}

interface ShadowDifference {
	equal: boolean;
	explained: boolean;
	// Why each side has events the other lacks; empty when equal.
	reasons: string[];
	// In the served answer and not in the store's, and the other way round.
	missing: string[];
	extra: string[];
}

const PLAIN_KEYS = new Set(["ids", "authors", "kinds", "since", "until", "limit"]);

/**
 * The class a filter is measured under. Filters with tags, search or anything else that
 * phase 1 does not read from the store are "other".
 * @param filter - A NIP-01 filter.
 */
const getFilterClass = (filter: Filter): FilterClass => {
	if (!filter || Object.keys(filter).some(key => !PLAIN_KEYS.has(key))) return "other";
	if (Array.isArray(filter.ids)) return "ids";
	if (Array.isArray(filter.authors)) return Array.isArray(filter.kinds) ? "authors+kinds" : "authors";
	return "other";
};

/**
 * The class of a whole REQ: the one its filters share, "other" when they don't or when any
 * of them is not compared yet.
 */
const getReqClass = (filters: Filter[]): FilterClass => {
	if (!Array.isArray(filters) || filters.length == 0) return "other";
	const first = getFilterClass(filters[0]);
	return filters.every(filter => getFilterClass(filter) == first) ? first : "other";
};

const oldest = (events: Event[]): number => events.reduce((min, event) => Math.min(min, event.created_at), Infinity);

/**
 * Compares both answers by event id and tries to explain what differs:
 * - superseded: the store keeps one version of a replaceable event, the current engine may
 *   still hold older ones.
 * - expired: NIP-40, the store drops them on read.
 * - tie: the other side hit a limit at or before that created_at and cut differently.
 * - served-incomplete: the current engine did not read everything (time budget, archive
 *   caps), so the store may rightly have more.
 * - store-incomplete: the store ran out of time budget.
 * @param served - What the relay sent (before per-client visibility).
 * @param stored - What the LMDB store answered to the same filters.
 * @param now - Unix time, for expirations.
 */
const compareAnswers = (served: ShadowSide, stored: ShadowSide, now: number): ShadowDifference => {

	const servedIds = new Set(served.events.map(event => event.id));
	const storedIds = new Set(stored.events.map(event => event.id));
	const missing = served.events.filter(event => !storedIds.has(event.id));
	const extra = stored.events.filter(event => !servedIds.has(event.id));

	if (missing.length == 0 && extra.length == 0) return { equal: true, explained: true, reasons: [], missing: [], extra: [] };

	const reasons = new Set<string>();
	let explained = true;

	const servedCut = served.more ? oldest(served.events) : -1;
	const storedCut = stored.more ? oldest(stored.events) : -1;
	const storedIncomplete = !stored.complete && !stored.more;

	for (const event of missing) {
		const expiration = getExpiration(event.tags);
		if (isReplaceableKind(event.kind) || isAddressableKind(event.kind)) reasons.add("superseded");
		else if (expiration != 0 && expiration < now) reasons.add("expired");
		else if (stored.more && event.created_at <= storedCut) reasons.add("tie");
		else if (storedIncomplete) reasons.add("store-incomplete");
		else explained = false;
	}

	for (const event of extra) {
		if (served.more && event.created_at <= servedCut) reasons.add("tie");
		else if (!served.complete) reasons.add("served-incomplete");
		else explained = false;
	}

	return { equal: false, explained, reasons: Array.from(reasons), missing: missing.map(event => event.id), extra: extra.map(event => event.id) };
};

/**
 * A percentile of a list of latencies.
 */
const percentile = (values: number[], p: number): number => {
	if (values.length == 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
};

export { getFilterClass, getReqClass, compareAnswers, percentile };
export type { FilterClass, ShadowSide, ShadowDifference };
