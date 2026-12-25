// A person's own events in and out of the relay: the pages of a download and the batches of an
// import. No database and no relay here (the caller passes them in), so it can be tested.

import { Event, getEventHash } from "nostr-tools";

import { NIP01_event } from "../../interfaces/nostr.js";
import { isAddressable, isEphemeral, isReplaceable } from "../nostr/NIP01.js";

const PAGE_EVENTS = 250;
// A page grows only when more events than it holds share one second.
const PAGE_EVENTS_MAX = 16000;
const U32_MAX = 0xFFFFFFFF;

interface OwnPage {
	// Newest first.
	events: Event[];
	// The page was cut at its limit: there may be older ones.
	more: boolean;
}

const signedPart = (event: Event): Event => ({ id: event.id, pubkey: event.pubkey, created_at: event.created_at, kind: event.kind, tags: event.tags, content: event.content, sig: event.sig });

/**
 * The event as it was signed, null when it can't be told any more. MySQL keeps ["-"] and
 * ["-", ""] as the same row, and only one of them gives the id back.
 */
const restoreSigned = (event: Event): Event | null => {
	const plain = signedPart(event);
	const matches = (e: Event): boolean => { try { return getEventHash(e) == e.id; } catch { return false; } };
	if (matches(plain)) return plain;
	const short = { ...plain, tags: plain.tags.map(tag => tag.length == 2 && !tag[1] ? [tag[0]] : tag) };
	return matches(short) ? short : null;
};

/**
 * Every event of a key, newest first and page by page, so memory holds one page at a time.
 * Older versions of what is kept once (profile, lists, articles) are left out.
 * @param read - The newest `limit` events up to `until`, that second included. It throws when
 * it can't answer: a cut download must not look like a whole one.
 * @param hidden - Events that are not to be handed out (removed, expired).
 * @param waiting - Accepted events the storage doesn't have yet.
 */
const ownEventPages = async function* (read: (until: number, limit: number) => Promise<OwnPage>, hidden: (event: Event) => boolean, waiting: Event[] = [], pageSize: number = PAGE_EVENTS): AsyncGenerator<Event[]> {

	const queue = [...waiting].sort((a, b) => b.created_at - a.created_at);
	// They may reach the storage while this runs.
	const waitingIds = new Set(queue.map(event => event.id));
	const versions = new Set<string>();
	const keep = (event: Event): boolean => {
		if (hidden(event)) return false;
		if (!isReplaceable(event.kind) && !isAddressable(event.kind)) return true;
		const key = `${event.kind}:${isAddressable(event.kind) ? event.tags.find(tag => tag[0] == "d")?.[1] ?? "" : ""}`;
		if (versions.has(key)) return false;
		versions.add(key);
		return true;
	};

	let until = U32_MAX;
	let limit = pageSize;
	// Ids already given out with the created_at the next page starts at.
	let seen = new Set<string>();
	while (true) {
		const page = await read(until, limit);
		const out: Event[] = [];
		for (const event of page.events) {
			if (seen.has(event.id) || waitingIds.has(event.id)) continue;
			while (queue.length > 0 && queue[0].created_at >= event.created_at) out.push(queue.shift() as Event);
			out.push(event);
		}
		const kept = out.filter(keep);
		if (kept.length > 0) yield kept;
		if (!page.more || page.events.length == 0) break;

		const last = page.events[page.events.length - 1].created_at;
		if (last < until) {
			until = last;
			seen = new Set(page.events.filter(event => event.created_at == last).map(event => event.id));
			limit = pageSize;
			continue;
		}
		if (limit >= PAGE_EVENTS_MAX) throw new Error(`more than ${limit} events with created_at ${until}`);
		page.events.forEach(event => seen.add(event.id));
		limit *= 4;
	}
	const rest = queue.filter(keep);
	if (rest.length > 0) yield rest;
};

// ── Import ──────────────────────────────────────────────────

const BATCH_EVENTS = 500;
// Checking a signature takes a millisecond or two of the only thread: a batch that takes longer
// than this hands the rest back, before any proxy gives up on the request.
const BATCH_BUDGET_MS = 20 * 1000;
const BUSY_WAIT_SECONDS = 30;

interface ImportResult {
	stored: number;
	already: number;
	refused: { reason: string, count: number }[];
	// Ids to send again after `wait` seconds.
	later: string[];
	wait: number;
}

/**
 * The events of an import body: one JSON per line, or a JSON array.
 * @returns The parsed values, null for what isn't JSON; or null when there are more than `max`.
 */
const parseBatch = (body: string, max: number = BATCH_EVENTS): unknown[] | null => {
	const text = body.replace(/^\uFEFF/, "").trim();
	if (text.startsWith("[")) {
		let list: unknown;
		try { list = JSON.parse(text); } catch { list = [null]; }
		if (!Array.isArray(list)) list = [null];
		return (list as unknown[]).length > max ? null : list as unknown[];
	}
	const lines = text.split("\n").filter(line => line.trim() != "");
	if (lines.length > max) return null;
	return lines.map(line => { try { return JSON.parse(line); } catch { return null; } });
};

// What the relay answers in an OK false, in words for the person.
const REFUSALS: [RegExp, string][] = [
	[/signature|hash is not valid|malformed/i, "Their signature is not valid"],
	[/expired/i, "They had an expiry date that has passed"],
	[/too many direct messages/i, "Over the direct messages this relay takes in a day"],
	[/too many tags|too large/i, "Too big for this relay"],
	[/deleted by its author/i, "You had deleted them"],
	[/asked to vanish/i, "You had asked this relay to forget them"],
	[/newer version|replaceable event is older/i, "A newer version is already here"],
	[/not a member|members? only|restricted/i, "This relay is only for its members"],
	[/banned/i, "Blocked by the moderators of this server"],
	[/invalid tags/i, "They carry tags this relay does not take"],
	[/difficulty|pow:/i, "This relay asks for more proof of work"],
];
const refusalReason = (message: string, event: Event, now: number): string => {
	if (/event timestamp/i.test(message)) return event.created_at > now ? "Dated in the future" : "Older than this relay keeps";
	return REFUSALS.find(([pattern]) => pattern.test(message))?.[1] || "Not accepted by the rules of this relay";
};

// The relay is behind or failed: nothing wrong with the event.
const isTemporary = (message: string): boolean => /^(rate-limited: (too many old events|relay is busy)|error:)/i.test(message);

/**
 * Takes a batch of events of one key. What never gets to the relay is only what an import must
 * not send: other people's events, the ones nobody stores, and old requests to vanish, which
 * would erase what the person is bringing. The relay decides on the rest.
 * @param pubkey - The signed-in key.
 * @param stored - Which of these ids are here already.
 * @param take - Hands one event to the relay, as if it came in an EVENT message.
 */
const importBatch = async (batch: unknown[], pubkey: string, stored: (ids: string[]) => Promise<Set<string>>, take: (event: Event) => Promise<{ accepted: boolean, message: string }>, maxEventBytes: number, budgetMs: number = BATCH_BUDGET_MS): Promise<ImportResult> => {

	const deadline = Date.now() + budgetMs;
	const now = Math.floor(Date.now() / 1000);
	const refused = new Map<string, number>();
	const refuse = (reason: string): void => { refused.set(reason, (refused.get(reason) || 0) + 1); };
	const result: ImportResult = { stored: 0, already: 0, refused: [], later: [], wait: 0 };

	const events = new Map<string, Event>();
	for (const item of batch) {
		// The same shape an EVENT message has to have. Fields that aren't part of an event are dropped.
		const parsed = NIP01_event.safeParse(["EVENT", item]);
		if (!parsed.success) { refuse("They are not Nostr events"); continue; }
		const event = parsed.data[1] as Event;
		if (event.pubkey != pubkey) { refuse("Signed by another key"); continue; }
		if (events.has(event.id)) { result.already++; continue; }
		if (isEphemeral(event.kind)) { refuse("Of a kind that is never stored"); continue; }
		if (event.kind == 62) { refuse("Requests to erase everything are not imported"); continue; }
		if (Buffer.byteLength(JSON.stringify(event)) > maxEventBytes) { refuse("Too big for this relay"); continue; }
		events.set(event.id, event);
	}

	// Running it again sends everything again: one query instead of a signature check each.
	const here = events.size > 0 ? await stored([...events.keys()]) : new Set<string>();
	// Deletions first, so what they delete isn't stored to be removed at once. Then the newest:
	// only the last version of a profile or a list is kept.
	const order = [...events.values()].filter(event => !here.has(event.id))
		.sort((a, b) => Number(b.kind == 5) - Number(a.kind == 5) || b.created_at - a.created_at);
	result.already += events.size - order.length;

	for (let i = 0; i < order.length; i++) {
		if (Date.now() > deadline) {
			result.later.push(...order.slice(i).map(event => event.id));
			break;
		}
		const { accepted, message } = await take(order[i]);
		if (accepted && /^duplicate/i.test(message)) result.already++;
		else if (accepted) result.stored++;
		else if (/^rate-limited/i.test(message) && isTemporary(message)) {
			result.later.push(...order.slice(i).map(event => event.id));
			result.wait = BUSY_WAIT_SECONDS;
			break;
		}
		else if (isTemporary(message)) { result.later.push(order[i].id); result.wait = BUSY_WAIT_SECONDS; }
		else refuse(refusalReason(message, order[i], now));
	}

	result.refused = [...refused].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count);
	return result;
};

export { BATCH_EVENTS, importBatch, ownEventPages, parseBatch, restoreSigned };
export type { ImportResult, OwnPage };
