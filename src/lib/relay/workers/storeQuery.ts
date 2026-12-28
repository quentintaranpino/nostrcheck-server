import { Filter } from "nostr-tools";
import workerpool from "workerpool";

import { StorePageResult, StoreQueryOptions, StoreQueryResult, StoreRecordsResult } from "../../../interfaces/relaystore.js";
import { openStore } from "../store/env.js";
import { OutOfTime, PageRead, pageReads } from "../store/pages.js";
import { DEFAULT_BUDGET_MS, collectRecords, queryEvents } from "../store/query.js";

/**
 * Answers a REQ from the LMDB store. The worker opens the environment read-only the first
 * time and keeps it: the main process is the only writer. Every read starts from a new
 * snapshot: lmdb keeps the last one for a moment, without what was written meanwhile.
 * @param path - Directory of the environment.
 * @param filters - NIP-01 filters.
 * @param maxLimit - The relay's max_limit.
 * @param options - Tenant, time budget and cursor cap.
 */
const _queryStore = (path: string, filters: Filter[], maxLimit: number, options: StoreQueryOptions): StoreQueryResult => {
	const opened = openStore(path, { readOnly: true });
	if (opened.store == null) {
		return { status: "error", message: opened.message, events: [], more: false, complete: false, timedOut: false, plans: [], scanned: 0, ms: 0 };
	}
	opened.store.root.resetReadTxn();
	return queryEvents(opened.store, filters, maxLimit, options);
};

/**
 * The records of a filter for COUNT and negentropy, from the LMDB store.
 * @param path - Directory of the environment.
 * @param filter - One NIP-01 filter.
 * @param maxRecords - Cap of records.
 * @param options - Tenant, time budget and the hidden lists.
 */
const _collectStore = (path: string, filter: Filter, maxRecords: number, options: StoreQueryOptions): StoreRecordsResult => {
	const opened = openStore(path, { readOnly: true });
	if (opened.store == null) {
		return { status: "error", message: opened.message, records: [], tooBig: false, complete: false, timedOut: false, plan: "none", indexOnly: false, scanned: 0, ms: 0 };
	}
	opened.store.root.resetReadTxn();
	return collectRecords(opened.store, filter, maxRecords, options);
};

/**
 * What a web page asks the LMDB store (store/pages.ts).
 * @param path - Directory of the environment.
 * @param read - Which one.
 * @param args - Its own arguments.
 * @param options - Time budget.
 */
const _readPage = (path: string, read: PageRead, args: unknown[], options: StoreQueryOptions): StorePageResult<unknown> => {
	const started = Date.now();
	const answer = (status: "success" | "error", message: string, data: unknown = null, timedOut: boolean = false): StorePageResult<unknown> => ({ status, message, data, timedOut, ms: Date.now() - started });
	const opened = openStore(path, { readOnly: true });
	if (opened.store == null) return answer("error", opened.message);
	try {
		opened.store.root.resetReadTxn();
		const run = pageReads[read] as (...given: unknown[]) => unknown;
		return answer("success", "", run(opened.store, started + (options.budgetMs ?? DEFAULT_BUDGET_MS), ...args));
	} catch (error) {
		return answer("error", error instanceof OutOfTime ? "out of time" : `${error}`, null, error instanceof OutOfTime);
	}
};

workerpool.worker({ _queryStore: _queryStore, _collectStore: _collectStore, _readPage: _readPage });

export { _queryStore, _collectStore, _readPage };
