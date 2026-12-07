import { Filter } from "nostr-tools";
import workerpool from "workerpool";

import { StoreQueryOptions, StoreQueryResult } from "../../../interfaces/relaystore.js";
import { openStore } from "../store/env.js";
import { queryEvents } from "../store/query.js";

/**
 * Answers a REQ from the LMDB store. The worker opens the environment read-only the first
 * time and keeps it: the main process is the only writer.
 * @param path - Directory of the environment.
 * @param filters - NIP-01 filters.
 * @param maxLimit - The relay's max_limit.
 * @param options - Tenant, time budget and cursor cap.
 */
const _queryStore = (path: string, filters: Filter[], maxLimit: number, options: StoreQueryOptions): StoreQueryResult => {
	const opened = openStore(path, { readOnly: true });
	if (opened.store == null) {
		return { status: "error", message: opened.message, events: [], more: false, complete: false, plans: [], scanned: 0, ms: 0 };
	}
	return queryEvents(opened.store, filters, maxLimit, options);
};

workerpool.worker({ _queryStore: _queryStore });

export { _queryStore };
