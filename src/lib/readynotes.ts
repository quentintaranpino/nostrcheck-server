import { Event, Filter } from "nostr-tools";
import { HEX64 } from "../interfaces/nostr.js";
import { LISTED_ROW } from "./accounts.js";
import { getConfig, isModuleEnabled, isOwnHost } from "./config/core.js";
import { dbMultiSelect } from "./database/core.js";
import { logger } from "./logger.js";
import { relays } from "./nostr/core.js";
import { OtherRelays, openRelays } from "./nostr/otherrelays.js";
import { getParentId, getRootId } from "./nostr/thread.js";
import { initRedis } from "./redis/client.js";
import { getRelayBans } from "./relay/bans.js";
import { readConversation } from "./relay/webevents.js";

// The notes of the people of this server and what others answer them, brought from a few other
// relays before anybody opens them. They are kept in Redis for a while, never in the relay:
// nobody sent them here. Whoever prints them looks at the bans and at what was deleted.

const SOON_MS = 10 * 60 * 1000;
const FIRST_MS = 3 * 60 * 1000;
// One look in this many is a whole one: everybody's week instead of the last day.
const WHOLE_EVERY = 6;
const KEPT_SECONDS = 2 * 60 * 60;
const DAY = 24 * 60 * 60;
const BITE = 50;
const MOST_ASKED = 500;
const MOST_IDS = 15000;
const MOST_ANSWERS = 150;
const MOST_BY_ONE = 30;
const MOST_LENGTH = 32 * 1024;

const NOTE = "ready:note:";
const PERSON = "ready:by:";

// What is needed of a note to find what it answers and what answers it.
type Brief = Pick<Event, "id" | "created_at"> & { above: string[] };

let looking = false;
// Notes of our people that only other relays have, until the next whole look.
let elsewhere: Brief[] = [];

const inBites = <T>(items: T[]): T[][] => Array.from({ length: Math.ceil(items.length / BITE) }, (_, i) => items.slice(i * BITE, (i + 1) * BITE));
const briefOf = (event: Event): Brief => ({ id: event.id, created_at: event.created_at, above: [...new Set([getRootId(event), getParentId(event)])].filter(id => id != "") });
const trim = ({ id, pubkey, kind, created_at, tags, content, sig }: Event): Event => ({ id, pubkey, kind, created_at, tags: tags.slice(0, 100), content, sig });

/** Each of these ids with its own event, when it is there, and what answers it, oldest first. */
const groupAnswers = (ids: string[], events: Event[]): Map<string, Event[]> => {
	const groups = new Map<string, Event[]>();
	const asked = new Set(ids);
	for (const event of [...events].sort((a, b) => a.created_at - b.created_at)) {
		if (event.content.length > MOST_LENGTH) continue;
		const named = event.tags.filter(tag => tag[0] == "e" || tag[0] == "E").map(tag => tag[1]);
		for (const id of new Set([event.id, ...named])) {
			if (!asked.has(id)) continue;
			const group = groups.get(id) ?? [];
			if (group.length < MOST_ANSWERS || id == event.id) group.push(trim(event));
			groups.set(id, group);
		}
	}
	return groups;
};

const keep = async (prefix: string, groups: Map<string, Event[]>): Promise<void> => {
	const redis = await initRedis();
	for (const [key, events] of groups) await redis.set(prefix + key, JSON.stringify(events), { EX: KEPT_SECONDS });
};

const people = async (): Promise<string[]> =>
	(await dbMultiSelect(["DISTINCT LOWER(hex) AS hex"], "registered", LISTED_ROW, [], false)).map(row => String(row.hex)).filter(hex => HEX64.test(hex));

/**
 * One look at the other relays.
 * @param whole - Everybody's last week, also what they only sent to other relays. Otherwise the last day of what is known.
 */
const bringNotes = async (others: OtherRelays, whole: boolean): Promise<{ notes: number, answers: number }> => {
	const since = Math.floor(Date.now() / 1000) - DAY * (whole ? 7 : 1);
	const keys = await people();
	const notes = new Map<string, Brief>();
	if (whole) elsewhere = [];
	for (const authors of inBites(keys)) {
		if (isModuleEnabled("relay", "")) for (const event of await readConversation([{ kinds: [1, 1111], authors, since, limit: MOST_ASKED }], MOST_ASKED, getRelayBans())) notes.set(event.id, briefOf(event));
		if (!whole || others.alive() == 0) continue;
		const byPerson = new Map<string, Event[]>();
		for (const event of (await others.ask([{ kinds: [1], authors, since, limit: MOST_ASKED }])).sort((a, b) => b.created_at - a.created_at)) {
			if (event.content.length > MOST_LENGTH) continue;
			const theirs = byPerson.get(event.pubkey) ?? [];
			if (theirs.length < MOST_BY_ONE) theirs.push(trim(event));
			byPerson.set(event.pubkey, theirs);
			if (!notes.has(event.id)) elsewhere.push(briefOf(event));
		}
		await keep(PERSON, byPerson);
	}
	for (const brief of elsewhere) if (brief.created_at >= since) notes.set(brief.id, brief);

	const newest = [...notes.values()].sort((a, b) => b.created_at - a.created_at);
	const ids = [...new Set(newest.flatMap(note => [note.id, ...note.above]))].slice(0, MOST_IDS);
	let answers = 0;
	for (const bite of inBites(ids)) {
		if (others.alive() == 0) break;
		const filters: Filter[] = [{ kinds: [1, 1111], "#e": bite, limit: MOST_ASKED }, { kinds: [1111], "#E": bite, limit: MOST_ASKED }, { kinds: [1, 20, 1111, 30023], ids: bite, limit: bite.length }];
		const groups = groupAnswers(bite, await others.ask(filters));
		for (const group of groups.values()) answers += group.length;
		await keep(NOTE, groups);
	}
	return { notes: notes.size, answers };
};

const look = async (whole: boolean): Promise<void> => {
	if (looking || !isModuleEnabled("frontend", "") || getConfig(null, ["relay", "readyNotes"]) == false) return;
	looking = true;
	const started = Date.now();
	const others = openRelays(relays.filter(url => !isOwnHost(new URL(url).hostname)));
	try {
		const { notes, answers } = await bringNotes(others, whole);
		logger.info(`bringNotes - ${whole ? "The week" : "The day"} of our people: ${notes} notes, ${answers} around them, ${others.alive()} relays, ${Date.now() - started} ms`);
	} catch (error) {
		logger.error(`bringNotes - Could not bring the notes: ${error}`);
	} finally {
		others.close();
		looking = false;
	}
};

const readList = async (key: string): Promise<Event[]> => {
	const events = await (await initRedis()).getJSON<Event[]>(key);
	return Array.isArray(events) ? events : [];
};

/** What was brought of these notes: them and what answers them, once each. */
const getReady = async (ids: string[]): Promise<Event[]> => [...new Map((await Promise.all(ids.map(id => readList(NOTE + id)))).flat().map(event => [event.id, event])).values()];

/** The notes somebody sent to other relays, newest first. */
const getReadyBy = (pubkey: string): Promise<Event[]> => readList(PERSON + pubkey);

/** Every ten minutes the last day, and once an hour the whole week. */
const startReadyNotes = (): void => {
	let times = 0;
	const next = (): Promise<void> => look(times++ % WHOLE_EVERY == 0);
	setTimeout(() => { next(); setInterval(next, SOON_MS).unref(); }, FIRST_MS).unref();
};

export { bringNotes, getReady, getReadyBy, groupAnswers, startReadyNotes };
