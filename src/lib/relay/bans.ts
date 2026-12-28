import { RowDataPacket } from "mysql2/promise";
import { connect } from "../database/core.js";
import { logger } from "../logger.js";
import { registerGauge } from "../diagnostics.js";
import { eventStore } from "../../interfaces/relay.js";

// Bans the relay applies when serving: events from banned pubkeys and banned events stay out of
// REQ results and live subscriptions without being deleted, so an unban brings them back.
// isEntityBanned is a Redis round trip per call, too slow for every served event. These sets
// hold a few dozen entries, are reloaded every minute and follow every ban made here.
const bannedPubkeys = new Set<string>();
const bannedEventIds = new Set<string>();
// Events hidden until a time in ms (Infinity: while the process lives): made inactive by an
// admin, or just removed while memory and the workers' cache may still have them.
const hiddenEvents = new Map<string, number>();
// Over this many ids the LMDB reader is not told about the deletions on their way: copying
// them on each REQ costs more than they are worth, the store has its own.
const HIDDEN_PENDING_MAX = 1000;

const refreshRelayBans = async (): Promise<void> => {

	const now = Date.now();
	for (const [id, until] of hiddenEvents) if (until <= now) hiddenEvents.delete(id);

	try {
		// A failed query throws and leaves the sets as they are: dropping every ban on a
		// transient error is worse than a stale one.
		const pool = await connect("refreshRelayBans");
		const [registeredRows] = await pool.query<RowDataPacket[]>("SELECT r.hex AS hex FROM banned b JOIN registered r ON r.id = b.originid WHERE b.origintable = 'registered' AND b.active = 1");
		const [pubkeyRows] = await pool.query<RowDataPacket[]>("SELECT p.hex AS hex FROM banned b JOIN pubkeys p ON p.id = b.originid WHERE b.origintable = 'pubkeys' AND b.active = 1");
		const [eventRows] = await pool.query<RowDataPacket[]>("SELECT e.event_id AS event_id FROM banned b JOIN events e ON e.id = b.originid WHERE b.origintable = 'events' AND b.active = 1");

		bannedPubkeys.clear();
		for (const row of [...registeredRows, ...pubkeyRows]) bannedPubkeys.add(String(row.hex).toLowerCase());
		bannedEventIds.clear();
		for (const row of eventRows) bannedEventIds.add(row.event_id);
	} catch (error) {
		logger.error(`refreshRelayBans - Error loading relay bans: ${error}`);
	}
};

const isRelayPubkeyBanned = (pubkey: string): boolean => bannedPubkeys.has(pubkey);

const isRelayHidden = (event: { id: string, pubkey: string }): boolean =>
	bannedPubkeys.has(event.pubkey) || bannedEventIds.has(event.id) || (hiddenEvents.get(event.id) ?? 0) > Date.now();

// The same sets as lists, for the LMDB store reader, which runs in another thread, plus the
// deletions waiting for the flush.
const getRelayBans = (): { hiddenPubkeys: string[], hiddenIds: string[] } => {
	const pending = eventStore.pendingDelete && eventStore.pendingDelete.size <= HIDDEN_PENDING_MAX ? eventStore.pendingDelete.keys() : [];
	return { hiddenPubkeys: Array.from(bannedPubkeys), hiddenIds: [...bannedEventIds, ...pending] };
};

/**
 * SQL that leaves the banned pubkeys and events out of a query over `events`, for the pages
 * that read the table directly. Capped; what is left goes through isRelayHidden anyway.
 */
const getBannedWhere = (): { where: string, params: string[] } => {
	const pubkeys = Array.from(bannedPubkeys).slice(0, 500);
	const ids = Array.from(bannedEventIds).slice(0, 500);
	const marks = (list: string[]): string => list.map(() => "?").join(",");
	return {
		where: (pubkeys.length > 0 ? ` AND pubkey NOT IN (${marks(pubkeys)})` : "") + (ids.length > 0 ? ` AND event_id NOT IN (${marks(ids)})` : ""),
		params: [...pubkeys, ...ids],
	};
};

/**
 * Hides events from every answer without touching their rows.
 * @param ids - Event ids.
 * @param ms - For how long. Left out, until unhideRelayEvents or a restart.
 */
const hideRelayEvents = (ids: string[], ms: number = Infinity): void => {
	const until = Date.now() + ms;
	for (const id of ids) if ((hiddenEvents.get(id) ?? 0) < until) hiddenEvents.set(id, until);
};

/**
 * Stops hiding events.
 * @param removedOnly - Leave the ones an admin made inactive: an event just removed was
 * accepted again.
 */
const unhideRelayEvents = (ids: string[], removedOnly: boolean = false): void => {
	for (const id of ids) if (!removedOnly || hiddenEvents.get(id) != Infinity) hiddenEvents.delete(id);
};

const setRelayPubkeyBan = (pubkey: string, banned: boolean): void => {
	if (banned) bannedPubkeys.add(pubkey); else bannedPubkeys.delete(pubkey);
};

const setRelayEventBan = (id: string, banned: boolean): void => {
	if (banned) bannedEventIds.add(id); else bannedEventIds.delete(id);
};

await refreshRelayBans();
setInterval(refreshRelayBans, 60 * 1000).unref();

// Sizes logged by lib/diagnostics.ts, to see what grows.
registerGauge("relay.bannedPubkeys", () => bannedPubkeys.size);
registerGauge("relay.bannedEvents", () => bannedEventIds.size);
registerGauge("relay.hiddenEvents", () => hiddenEvents.size);

export { refreshRelayBans, isRelayPubkeyBanned, isRelayHidden, getBannedWhere, hideRelayEvents, unhideRelayEvents, getRelayBans, setRelayPubkeyBan, setRelayEventBan };
