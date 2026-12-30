import { Event } from "nostr-tools";
import { plainText } from "./accountsigns.js";
import { AccountSigns, Doubt, DoubtAccount, DoubtReason, DoubtRow, Family, FamilySign, signWords } from "../interfaces/doubts.js";

/**
 * Which addresses somebody should look at, and why. Nothing here switches anyone off.
 *
 * Trust starts at the admins of the server: who they follow is "followed", and whoever
 * enough of those follow is "known". Only what they report counts, so nobody can bring an
 * account down with a handful of new keys. Being muted is an opinion most of the times: it
 * adds to another reason and never counts alone.
 *
 * A likeness that people have too, like a name with a number, is not a group by itself:
 * the accounts also have to come one after another.
 */

const KNOWN_FROM = 5;
const DOUBT = 3;
// Somebody known needs more to be in doubt, and somebody followed by an admin never is.
const DOUBT_KNOWN = 5;
const SERIOUS = new Set(["spam", "impersonation", "malware", "illegal"]);
// A hundred names say enough, the list goes in one column.
const MOST_PEOPLE = 100;
// Reports of taste, not of what somebody is here for.
const TASTE = new Set(["nudity", "profanity"]);

const HOUR = 60 * 60;
const DAY = 24 * HOUR;
const FAMILY = 5;
const FAMILY_GAP = 2 * DAY;
// One after another: this many with no longer than this between two.
const RUN = 5;
const RUN_GAP = 2 * HOUR;
// Names of a word and a number with nothing else in common, minutes apart.
const RUSH = 20;
const RUSH_GAP = 15 * 60;
const CLOCK_MIN = 10 * 60;
const CLOCK_MAX = 2 * DAY;
const CLOCK_SLACK = 6;
// The same time apart this many times is not chance. On a busy server some repeat, so it also
// has to stand out from the ones around it.
const CLOCK_TICKS = 4;
const CLOCK_AROUND = 10 * 60;
const CLOCK_STANDS = 8;
const WORDS_GAP = 7 * DAY;
// A text this long is not the same by chance.
const LONG_ABOUT = 40;
const MIN_ABOUT = 12;
const WRITES = 5;

type Trust = { roots: Set<string>; followed: Set<string>; known: Set<string>; followers: Map<string, number> };

/** Who the server trusts, from the follow lists of its admins and of the ones they follow. */
const buildTrust = (roots: string[], lists: Map<string, string[]>): Trust => {
	const followed = new Set(roots.flatMap(root => lists.get(root) || []));
	const times = new Map<string, number>();
	for (const key of followed) for (const other of new Set(lists.get(key) || [])) if (other != key) times.set(other, (times.get(other) || 0) + 1);
	return { roots: new Set(roots), followed, known: new Set([...times].filter(([, n]) => n >= KNOWN_FROM).map(([key]) => key)), followers: times };
};

const weigh = (trust: Trust, key: string): number => trust.roots.has(key) || trust.followed.has(key) ? 2 : trust.known.has(key) ? 1 : 0;

const gather = <T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> => {
	const groups = new Map<string, T[]>();
	for (const item of items) {
		const key = keyOf(item);
		const group = groups.get(key);
		if (group) group.push(item); else groups.set(key, [item]);
	}
	groups.delete("");
	return groups;
};

/**
 * What the accounts did, each on its own. Only the ones over the line come back.
 * @param line - Points to come back with, instead of the ones that make a doubt.
 */
const judge = (accounts: DoubtAccount[], signs: AccountSigns, trust: Trust, line?: number): Map<number, DoubtReason[]> => {
	const reports = gather(signs.reports, report => report.about);
	const mutes = gather(signs.mutes, mute => mute.about);
	const notes = new Map(signs.notes.map(one => [one.key, one]));
	const bots = new Set(signs.profiles.filter(one => one.bot).map(one => one.key));
	const doubts = new Map<number, DoubtReason[]>();

	for (const { id, key, admin, fine, gone } of accounts) {
		if (admin || gone || weigh(trust, key) == 2) continue;
		const reasons: DoubtReason[] = [];
		let points = 0;

		// One vote for each person, the worst they said.
		const votes = new Map<string, number>();
		const types = new Set<string>();
		let last = 0;
		for (const { by, type, at } of reports.get(key) || []) {
			if (by == key || at <= fine || TASTE.has(type) || weigh(trust, by) == 0) continue;
			votes.set(by, Math.max(votes.get(by) || 0, weigh(trust, by) * (SERIOUS.has(type) ? 1 : 0.5)));
			if (SERIOUS.has(type)) types.add(type);
			last = Math.max(last, at);
		}
		if (votes.size > 0) {
			points += [...votes.values()].reduce((all, vote) => all + vote, 0);
			reasons.push({ code: "reports", people: [...votes.keys()].slice(0, MOST_PEOPLE), types: [...types], at: last });
		}

		// Somebody already looked at its notes. One that says it is a bot repeats itself with every right.
		const written = fine > 0 ? undefined : notes.get(key);
		if (written && !bots.has(key) && written.count >= 20 && written.same >= written.count / 2) {
			points += DOUBT;
			reasons.push({ code: "same", count: written.same, of: written.count, text: written.text });
		}
		if (written && written.crowd >= 5 && written.same >= 5) {
			points += DOUBT;
			reasons.push({ code: "crowd", count: written.crowd, text: written.text });
		}

		const muted = new Set((mutes.get(key) || []).filter(mute => mute.by != key && weigh(trust, mute.by) > 0).map(mute => mute.by)).size;
		if (points > 0 && muted >= 2) {
			points += 1;
			reasons.push({ code: "mutes", people: muted });
		}

		if (points >= (line ?? (trust.known.has(key) ? DOUBT_KNOWN : DOUBT))) doubts.set(id, reasons);
	}
	return doubts;
};

/** The ones registered close to each other: this long without any ends the group. */
const inBursts = (accounts: DoubtAccount[], gap: number, least: number): DoubtAccount[][] => {
	const bursts: DoubtAccount[][] = [];
	for (const account of [...accounts].sort((a, b) => a.at - b.at)) {
		const last = bursts[bursts.length - 1];
		if (last && account.at - last[last.length - 1].at <= gap) last.push(account);
		else bursts.push([account]);
	}
	return bursts.filter(burst => new Set(burst.map(account => account.key)).size >= least);
};

const WORDS_AND_NUMBER = /^([a-z]{7,16})(\d{2,4})$/;

const wordOf = (account: DoubtAccount): string => WORDS_AND_NUMBER.exec(account.name.toLowerCase())?.[1] || "";
const digitsOf = (account: DoubtAccount): number => WORDS_AND_NUMBER.exec(account.name.toLowerCase())?.[2].length || 0;

/** Registered at the same distance from each other, to the second: a program that waits and repeats. */
const onTheClock = (accounts: DoubtAccount[]): DoubtAccount[][] => {
	const inOrder = [...accounts].sort((a, b) => a.at - b.at);
	const ticks: { gap: number; from: number; to: number }[] = [];
	// Up to three ahead, somebody else may have registered in between.
	inOrder.forEach((account, i) => {
		for (let to = i + 1; to < inOrder.length && to <= i + 3; to++) {
			const gap = inOrder[to].at - account.at;
			if (gap >= CLOCK_MIN && gap <= CLOCK_MAX) ticks.push({ gap, from: i, to });
		}
	});
	ticks.sort((a, b) => a.gap - b.gap);

	const groups: DoubtAccount[][] = [];
	for (let i = 0; i < ticks.length;) {
		let end = i;
		while (end < ticks.length && ticks[end].gap - ticks[i].gap <= CLOCK_SLACK) end++;
		const members = new Set(ticks.slice(i, end).flatMap(({ from, to }) => [from, to]));
		const { gap } = ticks[i];
		const around = end - i < CLOCK_TICKS ? 0 : ticks.filter(tick => Math.abs(tick.gap - gap) <= CLOCK_AROUND).length - (end - i);
		const byChance = around * (CLOCK_SLACK + 1) / (2 * CLOCK_AROUND);
		if (end - i >= CLOCK_TICKS + CLOCK_STANDS * byChance && members.size >= FAMILY) {
			groups.push([...members].sort((a, b) => a - b).map(at => inOrder[at]));
			i = end;
		} else i++;
	}
	return groups;
};

/** The ones whose name is made of the same words, found again and again with the words of each new one. */
const sameWords = (family: DoubtAccount[], others: DoubtAccount[]): DoubtAccount[] => {
	const words = family.map(wordOf).filter(word => word != "");
	const digits = new Set(family.map(digitsOf));
	const starts = (part: string): boolean => words.some(word => word.startsWith(part));
	const ends = (part: string): boolean => words.some(word => word.length > part.length && word.endsWith(part));
	const isAlike = (account: DoubtAccount): boolean => {
		const word = wordOf(account);
		if (word == "" || !digits.has(digitsOf(account))) return false;
		if (starts(word.slice(0, 5)) || ends(word.slice(-5))) return true;
		for (let cut = 4; cut <= word.length - 3; cut++) if (starts(word.slice(0, cut)) && ends(word.slice(cut))) return true;
		return false;
	};
	const alike: DoubtAccount[] = [];
	let left = others;
	for (;;) {
		const more = left.filter(isAlike);
		if (more.length == 0) return alike;
		alike.push(...more);
		words.push(...more.map(wordOf));
		left = left.filter(account => !more.includes(account));
	}
};

/** What a name with letters and numbers thrown in has in common with its siblings. */
const randomLook = (name: string): string => {
	const tail = /^(.{2,}[-_])[0-9a-f]{4,}$/.exec(name);
	if (tail) return tail[1];
	return name.length >= 10 && /^[a-z0-9]+$/.test(name) && /\d[a-z]/.test(name) ? `${name.slice(0, 2)}${name.length}` : "";
};

const plain = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Accounts that look made by the same hand. Whoever is trusted, paid or writes notes stays out,
 * the notes don't save who shares the text of the profile.
 * @param accounts - Every account, the ones switched off too: the next ones look like them.
 * @param signs - What the relay knows of them.
 */
const findFamilies = (accounts: DoubtAccount[], signs: AccountSigns, trust: Trust): Family[] => {
	const writes = new Set(signs.notes.filter(one => one.count >= WRITES).map(one => one.key));
	const abouts = new Map(signs.profiles.map(one => [one.key, plain(one.about)]));
	const open = accounts.filter(account => !account.admin && !account.paid && account.fine == 0 && weigh(trust, account.key) == 0);
	const quiet = open.filter(account => !writes.has(account.key));

	const found: { sign: FamilySign; members: DoubtAccount[] }[][] = [];
	const look = (sign: FamilySign, from: DoubtAccount[], likeness: (account: DoubtAccount) => string, isEnough: (key: string) => boolean): void => {
		for (const [key, group] of gather(from, likeness)) {
			for (const members of inBursts(group, FAMILY_GAP, FAMILY)) if (isEnough(key) || inBursts(members, RUN_GAP, RUN).length > 0) found.push([{ sign, members }]);
		}
	};
	look("about", open, ({ key }) => (abouts.get(key) || "").length >= MIN_ABOUT ? abouts.get(key) || "" : "", about => about.length >= LONG_ABOUT);
	look("numbered", quiet, ({ name }) => /^([a-z_-]{2,})\d{2,}$/i.exec(name)?.[1].toLowerCase() || "", () => false);
	look("random", quiet, ({ name }) => randomLook(name.toLowerCase()), () => true);

	const worded = quiet.filter(account => wordOf(account) != "");
	for (const members of onTheClock(worded)) {
		const from = members[0].at - WORDS_GAP, until = members[members.length - 1].at + WORDS_GAP;
		const alike = sameWords(members, worded.filter(account => !members.includes(account) && account.at >= from && account.at <= until));
		found.push([{ sign: "clock", members }, { sign: "words", members: alike }]);
	}
	for (const group of gather(worded, account => String(digitsOf(account))).values()) {
		for (const members of inBursts(group, RUSH_GAP, RUSH)) found.push([{ sign: "rush", members }]);
	}

	// Two groups are one when they share more than somebody who happens to be in both.
	const families: Map<DoubtAccount, Set<FamilySign>>[] = [];
	for (const parts of found) {
		let joined = new Map<DoubtAccount, Set<FamilySign>>();
		const add = (account: DoubtAccount, sign: FamilySign): void => { joined.set(account, (joined.get(account) || new Set<FamilySign>()).add(sign)); };
		for (const { sign, members } of parts) for (const member of members) add(member, sign);
		for (let i = families.length - 1; i >= 0; i--) {
			const other = families[i];
			const shared = [...joined.keys()].filter(account => other.has(account)).length;
			if (shared < 3 || shared < Math.min(joined.size, other.size) / 2) continue;
			const now = joined;
			joined = new Map(other);
			for (const [account, why] of now) why.forEach(sign => add(account, sign));
			families.splice(i, 1);
		}
		families.push(joined);
	}

	// Each account in one group, the biggest it belongs to.
	const taken = new Set<DoubtAccount>();
	return families.sort((a, b) => b.size - a.size).flatMap(family => {
		const members = [...family].filter(([account]) => !taken.has(account)).map(([account, why]) => ({ account, signs: [...why] }));
		if (members.length < FAMILY || members.every(({ account }) => account.gone)) return [];
		members.forEach(({ account }) => taken.add(account));
		return [{ members: members.sort((a, b) => a.account.at - b.account.at) }];
	});
};

/** Everyone in doubt, with the group they belong to and what they did. */
const findDoubts = (accounts: DoubtAccount[], signs: AccountSigns, trust: Trust): Doubt[] => {
	const judged = judge(accounts, signs, trust);
	const notes = new Map(signs.notes.map(one => [one.key, one.count]));
	const doubts = new Map<number, Doubt>();
	for (const { members } of findFamilies(accounts, signs, trust)) {
		const gone = members.filter(({ account }) => account.gone).length;
		for (const { account, signs: why } of members) if (!account.gone) doubts.set(account.id, { id: account.id, family: members[0].account.id, signs: why, reasons: judged.get(account.id) || [], gone, notes: notes.get(account.key) || 0, followers: trust.followers.get(account.key) || 0 });
	}
	for (const { id, key } of accounts) {
		const reasons = judged.get(id);
		if (reasons && !doubts.has(id)) doubts.set(id, { id, family: 0, signs: [], reasons, gone: 0, notes: notes.get(key) || 0, followers: trust.followers.get(key) || 0 });
	}
	return [...doubts.values()];
};

// It has to fit in a small model: many come with room for 4,000 tokens, thinking included.
const DESCRIBED_MEMBERS = 12;
const DESCRIBED_NOTES = 8;
const TOGETHER = 10 * 60;

const reasonFact = (reason: DoubtReason): string => {
	if (reason.code == "reports") return `${reason.people.length} trusted people reported it for ${reason.types.join(", ")}`;
	if (reason.code == "mutes") return `${reason.people} trusted people muted it`;
	if (reason.code == "same") return `${reason.count} of its last ${reason.of} notes are the same one`;
	return `${reason.count} of its notes mention a crowd`;
};

/** The most common one, and how many times. */
const mostOf = (items: string[]): { what: string, times: number } => {
	const times = new Map<string, number>();
	for (const item of items) if (item != "") times.set(item, (times.get(item) || 0) + 1);
	return [...times].reduce((most, [what, n]) => n > most.times ? { what, times: n } : most, { what: "", times: 0 });
};

const dayOf = (at: number): string => new Date(at * 1000).toISOString().slice(0, 16).replace("T", " ");

const fieldsOf = (content: string | undefined): { [field: string]: string } => {
	try {
		return Object.fromEntries(Object.entries(JSON.parse(content || "{}") || {}).filter((entry): entry is [string, string] => typeof entry[1] == "string"));
	} catch {
		return {};
	}
};

const hostOf = (url: string): string => {
	try { return new URL(url).hostname; } catch { return ""; }
};

type DescribedRow = Pick<DoubtRow, "name" | "domain" | "hex" | "at" | "signs" | "reasons" | "gone" | "followers" | "files">;

/** What can be counted of a group, or of one alone, in short sentences. */
const countFacts = (rows: DescribedRow[], profiles: Map<string, string>, notes: Event[] | null): string[] => {
	const facts: string[] = [];
	const isGroup = rows.length > 1;
	const dates = rows.map(row => row.at).sort((a, b) => a - b);
	if (isGroup) {
		facts.push(`Registered between ${dayOf(dates[0])} and ${dayOf(dates[dates.length - 1])}`);
		const together = Math.max(...dates.map(from => dates.filter(at => at >= from && at < from + TOGETHER).length));
		if (together > 1) facts.push(`${together} of them in the same ten minutes`);
	}
	const known = rows.map(row => ({ row, fields: fieldsOf(profiles.get(row.hex)) })).filter(({ row }) => profiles.has(row.hex));
	facts.push(isGroup ? `${known.length} have a public profile` : known.length == 1 ? "It has a public profile" : "It has no public profile");
	const others = known.map(({ row, fields }) => (fields.nip05 || "").toLowerCase() == `${row.name}@${row.domain}`.toLowerCase() ? "" : (fields.nip05 || "").split("@").pop() || "").filter(Boolean);
	if (isGroup) {
		const about = mostOf(known.map(({ fields }) => plain(fields.about || "")));
		if (about.times > 1) facts.push(`${about.times} say the same about themselves`);
		const picture = mostOf(known.map(({ fields }) => hostOf(fields.picture || "")));
		if (picture.times > 1) facts.push(`${picture.times} have a picture from ${picture.what}`);
		const other = mostOf(others);
		if (other.times > 1) facts.push(`${other.times} say their address is at ${other.what} and not here`);
	} else if (others.length > 0) facts.push(`Its profile says its address is at ${others[0]} and not here`);

	if (notes != null) {
		if (notes.length == 0) facts.push(isGroup ? "None has written a note" : "It has not written a note");
		else {
			const times = notes.map(note => note.created_at);
			const writers = new Set(notes.map(note => note.pubkey)).size;
			const texts = new Set(notes.map(note => plainText(note.content))).size;
			const having = (is: (note: Event) => boolean): number => notes.filter(is).length;
			if (isGroup) facts.push(`${writers} have written notes`);
			facts.push(`The last ${notes.length} notes are from ${dayOf(Math.min(...times))} to ${dayOf(Math.max(...times))}, with ${texts} different texts. ${having(note => /https?:\/\//.test(note.content))} have links and ${having(note => note.tags.some(tag => tag[0] == "e"))} answer somebody`);
		}
	}
	const followers = rows.reduce((all, row) => all + row.followers, 0);
	facts.push(followers == 0 ? "Nobody the admin trusts follows " + (isGroup ? "them" : "it") : `${followers} people the admin trusts follow ${isGroup ? "them" : "it"}`);
	const files = rows.reduce((all, row) => all + row.files, 0);
	if (files > 0) facts.push(`${files} files uploaded here`);
	if (rows[0].gone > 0) facts.push(`The admin already switched off ${rows[0].gone} like them`);
	return facts;
};

/** Some notes that are not the same, the most repeated first. */
const someNotes = (notes: Event[]): string[] => {
	const texts = new Map<string, { content: string, times: number }>();
	for (const { content } of notes) {
		const seen = texts.get(plainText(content));
		if (seen) seen.times++; else texts.set(plainText(content), { content, times: 1 });
	}
	return [...texts.values()].sort((a, b) => b.times - a.times).slice(0, DESCRIBED_NOTES)
		.map(({ content, times }) => `Note${times > 1 ? `, written ${times} times` : ""}. ${content.slice(0, 250)}`);
};

/**
 * What an AI model reads of a group, or of one alone: a summary of what was found and only what is public.
 * @param profiles - Their kind 0 content, by key.
 * @param notes - The last ones of all of them, null when they can't be read.
 */
const describeDoubt = (rows: DescribedRow[], profiles: Map<string, string>, notes: Event[] | null): string => {
	const some = rows.slice(0, DESCRIBED_MEMBERS);
	const found = [...new Set(rows.flatMap(row => [...row.signs.map(sign => signWords[sign]), ...(rows.length == 1 ? row.reasons.map(reasonFact) : [])]))];
	return [
		rows.length == 1 ? "One address." : `${rows.length} addresses${rows.length > some.length ? `, ${some.length} of them are below` : ""}.`,
		`Why the rules of the server noticed, they can be wrong. ${found.join(". ")}.`,
		`What the server counted. ${countFacts(rows, profiles, notes).join(". ")}.`,
		...some.map(row => `Address ${row.name}@${row.domain}, registered ${dayOf(row.at)}. Profile ${(profiles.get(row.hex) || "none").slice(0, 300)}`),
		...someNotes(notes || []),
	].join("\n");
};

export { describeDoubt, buildTrust, findDoubts, findFamilies, judge };
export type { Trust };
