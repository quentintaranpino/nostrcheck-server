import { Event } from "nostr-tools";
import { AccountSigns } from "../interfaces/doubts.js";
import { HEX64 } from "../interfaces/nostr.js";

// What the events of a relay, this one or another, say about some keys (lib/doubtrules.ts).

const LAST_NOTES = 60;
const CROWD = 10;

/** The keys a list names, once each. */
const namedKeys = (event: Pick<Event, "tags">): string[] => [...new Set(event.tags.filter(tag => tag[0] == "p" && HEX64.test(tag[1] || "")).map(tag => tag[1]))];

const plainText = (content: string): string => content.toLowerCase().replace(/(https?:\/\/|nostr:)\S+/g, "").replace(/[^\p{L}]+/gu, " ").trim().slice(0, 120);

const newestOfEach = (events: Event[]): Event[] => {
	const newest = new Map<string, Event>();
	for (const event of events) if ((newest.get(event.pubkey)?.created_at || 0) < event.created_at) newest.set(event.pubkey, event);
	return [...newest.values()];
};

/** What others say of these keys, and how their last notes look. Events about anybody else are left out. */
const signsFrom = (events: Event[], keys: string[]): AccountSigns => {
	const wanted = new Set(keys);
	const of = (kind: number): Event[] => events.filter(event => event.kind == kind);
	const signs: AccountSigns = { reports: [], mutes: [], notes: [], profiles: [] };
	for (const event of of(1984)) {
		// The ones of a file are about the file.
		if (event.tags.some(tag => tag[0] == "x")) continue;
		// About a note, the reason goes with the note.
		const type = event.tags.find(tag => (tag[0] == "e" || tag[0] == "p") && tag[2] && !/[:/]/.test(tag[2]))?.[2] || "";
		for (const key of namedKeys(event)) if (wanted.has(key)) signs.reports.push({ by: event.pubkey, about: key, type: type.toLowerCase(), at: event.created_at });
	}
	for (const event of newestOfEach(of(10000))) {
		for (const key of namedKeys(event)) if (wanted.has(key)) signs.mutes.push({ by: event.pubkey, about: key });
	}
	for (const event of newestOfEach(of(0))) {
		if (!wanted.has(event.pubkey)) continue;
		try {
			const { about, bot } = JSON.parse(event.content) || {};
			signs.profiles.push({ key: event.pubkey, about: typeof about == "string" ? about.slice(0, 300) : "", bot: bot === true, at: event.created_at });
		} catch { /* not a profile */ }
	}
	const written = new Map<string, Event[]>();
	for (const event of of(1)) if (wanted.has(event.pubkey)) written.set(event.pubkey, [...written.get(event.pubkey) || [], event]);
	for (const [key, all] of written) {
		const notes = all.sort((a, b) => b.created_at - a.created_at).slice(0, LAST_NOTES);
		// Links, mentions and numbers change in a text that is the same.
		const times = new Map<string, { count: number, text: string }>();
		for (const note of notes) {
			const text = plainText(note.content);
			if (text.length <= 15) continue;
			const seen = times.get(text) || { count: 0, text: note.content.slice(0, 200) };
			seen.count++;
			times.set(text, seen);
		}
		const most = [...times.values()].reduce((a, b) => b.count > a.count ? b : a, { count: 0, text: "" });
		signs.notes.push({ key, count: notes.length, same: most.count, crowd: notes.filter(note => namedKeys(note).length >= CROWD).length, text: most.text, at: notes[0].created_at });
	}
	return signs;
};

/** What two places know, together: a report is one in both, and of each key the newest profile and the notes of whoever has more. */
const joinSigns = (one: AccountSigns, other: AccountSigns): AccountSigns => {
	const once = <T>(items: T[], keyOf: (item: T) => string): T[] => [...new Map(items.map(item => [keyOf(item), item])).values()];
	const best = <T extends { key: string }>(items: T[], isBetter: (item: T, than: T) => boolean): T[] => {
		const kept = new Map<string, T>();
		for (const item of items) {
			const now = kept.get(item.key);
			if (!now || isBetter(item, now)) kept.set(item.key, item);
		}
		return [...kept.values()];
	};
	return {
		reports: once([...one.reports, ...other.reports], report => JSON.stringify(report)),
		mutes: once([...one.mutes, ...other.mutes], mute => mute.by + mute.about),
		notes: best([...one.notes, ...other.notes], (a, b) => a.count > b.count || (a.count == b.count && a.at > b.at)),
		profiles: best([...one.profiles, ...other.profiles], (a, b) => a.at > b.at),
	};
};

export { LAST_NOTES, joinSigns, namedKeys, newestOfEach, plainText, signsFrom };
