import { AccountSigns, Doubt, DoubtAccount, DoubtReason, Family, FamilySign } from "../interfaces/doubts.js";

/**
 * Which addresses somebody should look at, and why. Nothing here switches anyone off.
 *
 * Trust starts at the admins of the server: who they follow is "followed", and whoever
 * enough of those follow is "known". Only what they report counts, so nobody can bring an
 * account down with a handful of new keys. Being muted is an opinion most of the times: it
 * adds to another reason and never counts alone.
 */

const KNOWN_FROM = 5;
const DOUBT = 3;
// Somebody known needs more to be in doubt, and somebody followed by an admin never is.
const DOUBT_KNOWN = 5;
const SERIOUS = new Set(["spam", "impersonation", "malware", "illegal"]);
// Reports of taste, not of what somebody is here for.
const TASTE = new Set(["nudity", "profanity"]);

const FAMILY = 5;
const DAY = 24 * 60 * 60;
const FAMILY_GAP = 7 * DAY;
const RUSH = 8;
const RUSH_GAP = 2 * 60 * 60;
const CLOCK_MIN = 10 * 60;
const CLOCK_MAX = 2 * DAY;
const CLOCK_SLACK = 6;
const MIN_ABOUT = 12;

type Trust = { roots: Set<string>; followed: Set<string>; known: Set<string> };

/** Who the server trusts, from the follow lists of its admins and of the ones they follow. */
const buildTrust = (roots: string[], lists: Map<string, string[]>): Trust => {
	const followed = new Set(roots.flatMap(root => lists.get(root) || []));
	const times = new Map<string, number>();
	for (const key of followed) for (const other of new Set(lists.get(key) || [])) if (other != key) times.set(other, (times.get(other) || 0) + 1);
	return { roots: new Set(roots), followed, known: new Set([...times].filter(([, n]) => n >= KNOWN_FROM).map(([key]) => key)) };
};

const weigh = (trust: Trust, key: string): number => trust.roots.has(key) || trust.followed.has(key) ? 2 : trust.known.has(key) ? 1 : 0;

const gather = <T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> => {
	const groups = new Map<string, T[]>();
	for (const item of items) groups.set(keyOf(item), [...(groups.get(keyOf(item)) || []), item]);
	groups.delete("");
	return groups;
};

/** What the accounts did, each on its own. Only the ones over the line come back. */
const judge = (accounts: DoubtAccount[], signs: AccountSigns, trust: Trust): Map<number, DoubtReason[]> => {
	const reports = gather(signs.reports, report => report.about);
	const mutes = gather(signs.mutes, mute => mute.about);
	const notes = new Map(signs.notes.map(one => [one.key, one]));
	const doubts = new Map<number, DoubtReason[]>();

	for (const { id, key, safe } of accounts) {
		if (safe || weigh(trust, key) == 2) continue;
		const reasons: DoubtReason[] = [];
		let points = 0;

		// One vote for each person, the worst they said.
		const votes = new Map<string, number>();
		const types = new Set<string>();
		for (const { by, type } of reports.get(key) || []) {
			if (by == key || TASTE.has(type) || weigh(trust, by) == 0) continue;
			votes.set(by, Math.max(votes.get(by) || 0, weigh(trust, by) * (SERIOUS.has(type) ? 1 : 0.5)));
			if (SERIOUS.has(type)) types.add(type);
		}
		if (votes.size > 0) {
			points += [...votes.values()].reduce((all, vote) => all + vote, 0);
			reasons.push({ code: "reports", people: votes.size, types: [...types] });
		}

		const last = notes.get(key);
		if (last && last.count >= 20 && last.same >= last.count / 2) {
			points += DOUBT;
			reasons.push({ code: "same", count: last.same, of: last.count });
		}
		if (last && last.crowd >= 5 && last.same >= 5) {
			points += DOUBT;
			reasons.push({ code: "crowd", count: last.crowd });
		}

		const muted = new Set((mutes.get(key) || []).filter(mute => mute.by != key && weigh(trust, mute.by) > 0).map(mute => mute.by)).size;
		if (points > 0 && muted >= 2) {
			points += 1;
			reasons.push({ code: "mutes", people: muted });
		}

		if (points >= (trust.known.has(key) ? DOUBT_KNOWN : DOUBT)) doubts.set(id, reasons);
	}
	return doubts;
};

/** The ones registered close to each other: this long without any ends the group. */
const inBursts = (accounts: DoubtAccount[], gap: number = FAMILY_GAP, least: number = FAMILY): DoubtAccount[][] => {
	const bursts: DoubtAccount[][] = [];
	for (const account of [...accounts].sort((a, b) => a.at - b.at)) {
		const last = bursts[bursts.length - 1];
		if (last && account.at - last[last.length - 1].at <= gap) last.push(account);
		else bursts.push([account]);
	}
	return bursts.filter(burst => new Set(burst.map(account => account.key)).size >= least);
};

const WORDS_AND_NUMBER = /^([a-z]{7,16})(\d{2,4})$/;

/** Registered at the same distance from each other, to the second: a program that waits and repeats. */
const onTheClock = (accounts: DoubtAccount[]): DoubtAccount[][] => {
	const inOrder = [...accounts].sort((a, b) => a.at - b.at);
	const pairs: { gap: number; two: DoubtAccount[] }[] = [];
	// Up to three ahead, somebody else may have registered in between.
	inOrder.forEach((account, i) => inOrder.slice(i + 1, i + 4).forEach(next => {
		const gap = next.at - account.at;
		if (gap >= CLOCK_MIN && gap <= CLOCK_MAX) pairs.push({ gap, two: [account, next] });
	}));
	pairs.sort((a, b) => a.gap - b.gap);
	const groups: DoubtAccount[][] = [];
	for (let i = 0; i < pairs.length;) {
		let end = i;
		while (end < pairs.length && pairs[end].gap - pairs[i].gap <= CLOCK_SLACK) end++;
		const members = [...new Set(pairs.slice(i, end).flatMap(pair => pair.two))];
		if (end - i >= FAMILY - 1 && members.length >= FAMILY) { groups.push(members); i = end; }
		else i++;
	}
	return groups;
};

/** The ones whose name is made of the same words, found again and again with the words of each new one. */
const sameWords = (family: DoubtAccount[], others: DoubtAccount[]): DoubtAccount[] => {
	const partsOf = (account: DoubtAccount): string[] => (WORDS_AND_NUMBER.exec(account.name.toLowerCase()) || []).slice(1);
	const words = family.map(account => partsOf(account)[0]).filter(word => word);
	const digits = new Set(family.map(account => partsOf(account)[1]?.length));
	const starts = (part: string): boolean => words.some(word => word.startsWith(part));
	const ends = (part: string): boolean => words.some(word => word.length > part.length && word.endsWith(part));
	const isAlike = (account: DoubtAccount): boolean => {
		const [word, number] = partsOf(account);
		if (!word || !digits.has(number.length)) return false;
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
		words.push(...more.map(account => partsOf(account)[0]));
		left = left.filter(account => !more.includes(account));
	}
};

/** Many names of the same shape, one after another in a few hours. */
const inRushes = (accounts: DoubtAccount[]): DoubtAccount[][] =>
	[...gather(accounts, ({ name }) => String(/\d+$/.exec(name)?.[0].length || "")).values()].flatMap(group => inBursts(group, RUSH_GAP, RUSH));

/** What a name with letters and numbers thrown in has in common with its siblings. */
const randomLook = (name: string): string => {
	const tail = /^(.{2,}[-_])[0-9a-f]{4,}$/.exec(name);
	if (tail) return tail[1];
	return name.length >= 10 && /^[a-z0-9]+$/.test(name) && /\d[a-z]/.test(name) ? `${name.slice(0, 2)}${name.length}` : "";
};

const plain = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Accounts that look made by the same hand. Whoever is trusted or writes notes stays out.
 * @param accounts - Every account.
 * @param signs - What the relay knows of them.
 */
const findFamilies = (accounts: DoubtAccount[], signs: AccountSigns, trust: Trust): Family[] => {
	const writes = new Set(signs.notes.filter(one => one.count >= 5).map(one => one.key));
	const abouts = new Map(signs.abouts.map(one => [one.key, plain(one.text)]));
	const open = accounts.filter(account => !account.safe && weigh(trust, account.key) == 0);
	const quiet = open.filter(account => !writes.has(account.key));

	const found: { sign: FamilySign; members: DoubtAccount[] }[] = [];
	const look = (sign: FamilySign, from: DoubtAccount[], likeness: (account: DoubtAccount) => string): void => {
		for (const group of gather(from, likeness).values()) for (const members of inBursts(group)) found.push({ sign, members });
	};
	// Having written doesn't save who shares the text of the profile with others of the same days.
	look("about", open, ({ key }) => (abouts.get(key) || "").length >= MIN_ABOUT ? abouts.get(key) || "" : "");
	look("numbered", quiet, ({ name }) => /^([a-z_-]{2,})\d{2,}$/i.exec(name)?.[1].toLowerCase() || "");
	look("random", quiet, ({ name }) => randomLook(name.toLowerCase()));

	const worded = quiet.filter(account => WORDS_AND_NUMBER.test(account.name.toLowerCase()));
	for (const members of inRushes(worded)) found.push({ sign: "rush", members });
	for (const members of onTheClock(worded)) {
		found.push({ sign: "clock", members });
		const first = Math.min(...members.map(one => one.at)) - FAMILY_GAP, last = Math.max(...members.map(one => one.at)) + FAMILY_GAP;
		const alike = sameWords(members, worded.filter(account => !members.includes(account) && account.at >= first && account.at <= last));
		if (alike.length > 0) found.push({ sign: "words", members: [members[0], ...alike] });
	}

	// The same account in two groups makes them one.
	const families: { signs: Set<FamilySign>; members: Set<DoubtAccount> }[] = [];
	for (const { sign, members } of found) {
		const joined = { signs: new Set([sign]), members: new Set(members) };
		for (let i = families.length - 1; i >= 0; i--) {
			if (!members.some(member => families[i].members.has(member))) continue;
			families[i].signs.forEach(one => joined.signs.add(one));
			families[i].members.forEach(one => joined.members.add(one));
			families.splice(i, 1);
		}
		families.push(joined);
	}
	return families.map(({ signs: why, members }) => {
		const inOrder = [...members].sort((a, b) => a.at - b.at);
		return { name: inOrder[0].name, signs: [...why], ids: inOrder.map(account => account.id) };
	}).sort((a, b) => b.ids.length - a.ids.length);
};

/** Everyone in doubt, with the family they belong to and what they did. */
const findDoubts = (accounts: DoubtAccount[], signs: AccountSigns, trust: Trust): Doubt[] => {
	const judged = judge(accounts, signs, trust);
	const doubts = new Map<number, Doubt>();
	for (const { name, signs: why, ids } of findFamilies(accounts, signs, trust)) for (const id of ids) doubts.set(id, { id, family: name, signs: why, reasons: judged.get(id) || [] });
	for (const [id, reasons] of judged) if (!doubts.has(id)) doubts.set(id, { id, family: "", signs: [], reasons });
	return [...doubts.values()];
};

export { buildTrust, findDoubts, findFamilies, judge };
export type { Trust };
