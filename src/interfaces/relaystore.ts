import { Event } from "nostr-tools";
import type { Database, RootDatabase } from "lmdb";

// relay.storage: which engine holds the relay events.
//   mysql      memory chunks + MySQL, as always (default)
//   shadow     same, and LMDB is written and compared without serving anything from it
//   lmdb       LMDB serves, MySQL keeps receiving writes
//   lmdb-only  LMDB alone
type RelayStorage = "mysql" | "shadow" | "lmdb" | "lmdb-only";

type StoreDB = Database<Buffer, Buffer>;

interface StoreEnv {
	path: string;
	readOnly: boolean;
	root: RootDatabase<Buffer, Buffer>;
	ev: StoreDB;
	id: StoreDB;
	ca: StoreDB;
	kc: StoreDB;
	pkc: StoreDB;
	tg: StoreDB;
	ad: StoreDB;
	ex: StoreDB;
	del: StoreDB;
	van: StoreDB;
	// Missing when a store from before they existed is opened read-only.
	wd?: StoreDB;
	wc?: StoreDB;
	meta: StoreDB;
}

// A word of a search, or the ones a half written word stands for, and how many entries they have.
interface StoreWordGroup {
	prefixes: Buffer[];
	count: number;
}

interface StoreOpenResult {
	status: "success" | "error";
	message: string;
	store: StoreEnv | null;
}

// tenant + kind + flags: the value of every index entry and the head of a `ca` summary.
interface StoreIv {
	tenantid: number;
	kind: number;
	flags: number;
}

interface StoreSummary extends StoreIv {
	expiration: number;
	id: string;
	pubkey: string;
}

interface StoreRecordHeader extends StoreIv {
	version: number;
	created_at: number;
	received_at: number;
	expiration: number;
	metaLength: number;
}

interface StoreRecord extends StoreRecordHeader {
	metadata: { [key: string]: string | string[] };
	json: string;
}

interface StorePutOptions {
	// 0 for the shared space, the tenant id when the receiving tenant is isolated.
	scope: number;
	// false: the caller already decided the event is accepted, only what the store can't hold
	// is refused (a duplicate, an older replaceable). true: tombstones, requests to vanish and
	// expiration are checked too, and deletions are carried out.
	enforce: boolean;
	// A kind 5 removes its author's own events from the store in the same transaction, even
	// with enforce off.
	carryOut?: boolean;
	// A request to vanish leaves a mark until what it removes is gone (getPendingVanishes).
	trackVanish?: boolean;
	receivedAt?: number;
	checked?: boolean;
	now?: number;
}

interface StoreWriteResult {
	status: "success" | "error";
	message: string;
	stored: boolean;
	seq: number;
	replaced: number;
	deleted: number;
}

interface StoreQueryOptions {
	// Only events received by this tenant (isolated mode).
	tenantid?: number;
	// Events of these tenants stay out: the isolated ones, for a reader of the shared relay.
	excludeTenants?: number[];
	budgetMs?: number;
	// The answer brings the JSON of each event as it is stored (`texts`), and `events` only what
	// the relay looks at before sending them: it spares copying and writing every event again.
	asText?: boolean;
	// Cap of the whole answer, all filters together, in events and in bytes of JSON.
	maxTotal?: number;
	maxBytes?: number;
	maxCursors?: number;
	// NIP-50: events a search may read before it gives up (default in query.ts).
	searchMaxScanned?: number;
	now?: number;
	// What the reader may see, applied before the limit. With `visibility` on, private kinds
	// (4, 14, 1059) are only for `authed`, the NIP-42 pubkeys of the reader. The hidden lists
	// are the relay bans and the deletions still on their way.
	visibility?: boolean;
	authed?: string[];
	hiddenPubkeys?: string[];
	hiddenIds?: string[];
}

// busy: too many reads waiting. dropped: nobody was waiting for it any more.
type StoreReadStatus = "success" | "error" | "unsupported" | "busy" | "dropped";

interface StoreQueryResult {
	status: StoreReadStatus;
	message: string;
	events: Event[];
	// With asText: the JSON of each one of `events`, in the same order.
	texts?: string[];
	more: boolean;
	complete: boolean;
	// The time budget cut it: there may be matches it did not reach.
	timedOut: boolean;
	plans: string[];
	scanned: number;
	ms: number;
}

interface StoreRecordsResult {
	status: StoreReadStatus;
	message: string;
	// id, created_at and pubkey of each match: what COUNT, its HLL and negentropy need.
	records: { id: string, created_at: number, pubkey: string }[];
	// More matches than the cap: the records are a part of them.
	tooBig: boolean;
	// False when the cap or the time budget cut the walk.
	complete: boolean;
	timedOut: boolean;
	plan: string;
	// True when no event had to be opened.
	indexOnly: boolean;
	scanned: number;
	ms: number;
}

// An event as the web shows it (store/pages.ts).
interface StoreWebEvent {
	event_id: string;
	pubkey: string;
	kind: number;
	created_at: number;
	received_at: number;
	content: string;
	tags: string[][];
	checked: boolean;
}

// What the order and the search of a list need of an event.
type StoreListItem = Pick<StoreWebEvent, "event_id" | "pubkey" | "kind" | "created_at" | "received_at"> & { content?: string };

interface StoreListQuery {
	sort: string;
	desc: boolean;
	offset: number;
	limit: number;
	search: string;
	skip: string[];
	extra: StoreListItem[];
}

interface StoreListResult {
	rows: (StoreWebEvent | { extra: string })[];
	total: number;
	// Without the search.
	all: number;
	// Events a search read when it did not get to the oldest one, 0 when it did.
	searched: number;
}

interface StoreReportRow {
	event_id: string;
	checked: boolean;
	reporter: string;
	content: string;
	created_at: number;
	blob_hash: string;
	// The rest of the x tag as JSON, as eventtags keeps it.
	report_type_extra: string | null;
}

interface StorePageResult<T> {
	status: StoreReadStatus;
	message: string;
	data: T | null;
	timedOut: boolean;
	ms: number;
}

// How the events of an updated server go from the database to LMDB alone, for the overview.
// move: LMDB takes the ones there were. leave: it has them all and the database keeps a copy.
// free: nobody uses that copy. Empty: nothing to do, or a server that started on LMDB.
type OldCopyStep = "" | "move" | "leave" | "free" | "freeing";

interface OldCopy {
	step: OldCopyStep;
	events: number;
	// Size of the event tables in the database.
	bytes: number;
	// Since when the relay runs on LMDB alone.
	since: string;
	error: string;
	// Of the move. waiting: the relay is loading first. space: there is no room, megabytes.
	phase: "none" | "waiting" | "running" | "space" | "failed";
	percent: number;
	needed: number;
	free: number;
}

export { OldCopy, OldCopyStep, StoreWebEvent, StoreListItem, StoreListQuery, StoreListResult, StoreReportRow, StorePageResult, RelayStorage, StoreDB, StoreEnv, StoreWordGroup, StoreOpenResult, StoreIv, StoreSummary, StoreRecordHeader, StoreRecord, StorePutOptions, StoreWriteResult, StoreQueryOptions, StoreReadStatus, StoreQueryResult, StoreRecordsResult };
