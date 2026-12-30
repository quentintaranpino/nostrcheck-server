import { describe, expect, it } from "vitest";
import { buildTrust, findDoubts, describeDoubt } from "../src/lib/doubtrules.js";
import { AccountSigns, DoubtAccount } from "../src/interfaces/doubts.js";

const HOUR = 3600;
const START = 1796000000;
const key = (n: number): string => n.toString(16).padStart(64, "0");
const account = (id: number, name: string, at: number = START + id * 40 * 24 * HOUR, more: Partial<DoubtAccount> = {}): DoubtAccount => ({ id, key: key(id), name, at, admin: false, paid: false, fine: 0, gone: false, ...more });
const signs = (some: Partial<AccountSigns> = {}): AccountSigns => ({ reports: [], mutes: [], notes: [], profiles: [], ...some });

// The admin follows 1000 to 1009, and all of those follow 2000 and 2001.
const ADMIN = key(999);
const friends = Array.from({ length: 10 }, (_, i) => key(1000 + i));
const trust = buildTrust([ADMIN], new Map([[ADMIN, friends], ...friends.map(friend => [friend, [key(2000), key(2001)]] as [string, string[]])]));
const report = (by: string, about: number, type: string = "spam", at: number = START) => ({ by, about: key(about), type, at });
const note = (id: number, count: number, same: number, crowd: number) => ({ key: key(id), count, same, crowd, text: "Buy now" });

describe("addresses in doubt, for what they do", () => {
	const one = [account(1, "somebody")];
	const found = (some: Partial<AccountSigns>, accounts = one) => findDoubts(accounts, signs(some), trust).map(doubt => doubt.reasons.map(reason => reason.code).join());

	it("counts the reports of trusted people only", () => {
		expect(found({ reports: [report(friends[0], 1), report(friends[1], 1)] })).toEqual(["reports"]);
		expect(found({ reports: Array.from({ length: 50 }, (_, i) => report(key(5000 + i), 1)) })).toEqual([]);
	});
	it("one person is not enough, however many times they report", () => {
		expect(found({ reports: [report(friends[0], 1), report(friends[0], 1), report(friends[0], 1)] })).toEqual([]);
	});
	it("nudity is not a reason", () => {
		expect(found({ reports: friends.map(friend => report(friend, 1, "nudity")) })).toEqual([]);
	});
	it("being muted only adds to something else", () => {
		const mutes = friends.map(by => ({ by, about: key(1) }));
		expect(found({ mutes })).toEqual([]);
		expect(found({ mutes, reports: [report(friends[0], 1)] })).toEqual(["reports,mutes"]);
	});
	it("sees the same note again and again, and the crowds", () => {
		expect(found({ notes: [note(1, 60, 48, 0)] })).toEqual(["same"]);
		expect(found({ notes: [note(1, 60, 10, 10)] })).toEqual(["crowd"]);
		expect(found({ notes: [note(1, 60, 5, 0)] })).toEqual([]);
	});
	it("leaves out the admins and the ones they follow", () => {
		const loud = (id: number) => ({ notes: [note(id, 60, 60, 0)] });
		expect(found(loud(1), [account(1, "somebody", START, { admin: true })])).toEqual([]);
		expect(found(loud(1000), [account(1000, "friend")])).toEqual([]);
	});
	it("somebody who paid is judged for what they do", () => {
		expect(found({ notes: [note(1, 60, 60, 0)] }, [account(1, "somebody", START, { paid: true })])).toEqual(["same"]);
	});
	it("a robot that says so can repeat itself", () => {
		expect(found({ notes: [note(1, 60, 60, 0)], profiles: [{ key: key(1), about: "", bot: true }] })).toEqual([]);
	});
	it("fine covers what was seen, not what comes later", () => {
		const accounts = [account(1, "somebody", START, { fine: START + HOUR })];
		expect(found({ reports: [report(friends[0], 1), report(friends[1], 1)], notes: [note(1, 60, 60, 0)] }, accounts)).toEqual([]);
		expect(found({ reports: [report(friends[0], 1, "spam", START + 2 * HOUR), report(friends[1], 1, "spam", START + 2 * HOUR)] }, accounts)).toEqual(["reports"]);
	});
	it("asks for more when the person is known", () => {
		const accounts = [account(2000, "known")];
		expect(found({ reports: [report(friends[0], 2000), report(friends[1], 2000)] }, accounts)).toEqual([]);
		expect(found({ reports: friends.slice(0, 3).map(friend => report(friend, 2000)) }, accounts)).toEqual(["reports"]);
	});
});

describe("accounts made by the same hand", () => {
	const all = (accounts: DoubtAccount[], some: Partial<AccountSigns> = {}) => findDoubts(accounts, signs(some), trust);
	const sizes = (accounts: DoubtAccount[], some: Partial<AccountSigns> = {}) => {
		const groups = new Map<number, number>();
		for (const { family } of all(accounts, some)) groups.set(family, (groups.get(family) || 0) + 1);
		return [...groups.values()].sort((a, b) => b - a);
	};
	const named = (names: string[], gap: number, from: number = START, id: number = 1) => names.map((name, i) => account(id + i, name, from + i * gap));
	// People don't keep the time.
	const loose = (names: string[], gap: number) => named(names, gap).map((one, i) => ({ ...one, at: one.at + i * i * 97 }));
	const robo = (count: number) => Array.from({ length: count }, (_, i) => `robo${100 + i}`);
	const clocked = ["quietecho789", "hollowember802", "neonraven824", "velvetbasil349", "rustydrift283"];

	it("the same name with another number, one after another", () => {
		expect(sizes(named(robo(6), HOUR))).toEqual([6]);
		expect(sizes(named(robo(6), 30 * 24 * HOUR))).toEqual([]);
	});
	it("a word that people like is not a group", () => {
		expect(sizes(loose(["bitcoin21", "bitcoin77", "bitcoin2009", "bitcoin420", "bitcoin100", "bitcoin69"], 26 * HOUR))).toEqual([]);
		expect(sizes(loose(["david85", "david1990", "david77", "david2001", "david12"], 30 * HOUR))).toEqual([]);
	});
	it("names of a meetup are not a group", () => {
		expect(sizes(loose(["patricia90", "fernando85", "leonardo77", "gabriela92", "santiago88", "mariana2001", "ricardo79", "beatriz84"], HOUR / 2))).toEqual([]);
	});
	it("random letters", () => {
		expect(sizes(named(["scux2uwn8y1xx6", "scf5foaaf033bu", "sc4blzilydl7r9", "sc3nakapegt0y6", "sc2e54h2iftidu"], HOUR))).toEqual([5]);
	});
	it("one every six hours to the second, and later the ones with the same words", () => {
		const late = account(9, "quietraven555", START + 40 * HOUR);
		const doubts = all([...named(clocked, 6 * HOUR + 2), late, account(10, "velocity303", START + 50 * HOUR)]);
		expect(doubts.map(doubt => [doubt.id, doubt.family, doubt.signs.join()])).toEqual([[1, 1, "clock"], [2, 1, "clock"], [3, 1, "clock"], [4, 1, "clock"], [5, 1, "clock"], [9, 1, "words"]]);
	});
	it("many of the same kind of name, minutes apart", () => {
		const names = Array.from({ length: 24 }, (_, i) => `${"abcdefghijklmnopqrstuvwxyz".slice(i, i + 3)}${"zyxwvutsrqponmlkjihgfedcba".slice(i, i + 5)}abc${10 + i}`);
		expect(sizes(named(names, 90))).toEqual([24]);
		expect(sizes(loose(names, 2 * HOUR))).toEqual([]);
	});
	it("chance is not a robot, also on a busy server", () => {
		// The same every time: a fixed sequence, not Math.random.
		let seed = 7;
		const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
		const word = () => Array.from({ length: 8 }, () => "abcdefghijklmnopqrstuvwxyz"[Math.floor(random() * 26)]).join("");
		const accounts = Array.from({ length: 1200 }, (_, i) => account(i + 1, `${word()}${10 + Math.floor(random() * 90)}`, START + Math.floor(random() * 60 * 24 * HOUR)));
		expect(all(accounts)).toEqual([]);
	});
	it("the same text in the profile, also when they write", () => {
		const accounts = named(["ana", "bruno", "carla", "david", "elena"], HOUR);
		const written = accounts.map((_, i) => note(i + 1, 30, 2, 0));
		const saying = (about: string) => accounts.map(({ key }) => ({ key, about, bot: false }));
		expect(sizes(accounts, { profiles: saying("Best  crypto signals here"), notes: written })).toEqual([5]);
		const days = accounts.map((one, i) => ({ ...one, at: START + i * 24 * HOUR }));
		expect(sizes(days, { profiles: saying("Just a bitcoiner") })).toEqual([]);
		expect(sizes(days, { profiles: saying("Best crypto signals here, join the group before it is full") })).toEqual([5]);
	});
	it("one in both does not make two groups one", () => {
		const robots = named(robo(6), HOUR);
		const others = named(["ana", "bruno", "carla", "elena"], HOUR, START, 20);
		const profiles = [robots[0], ...others].map(({ key }) => ({ key, about: "Best crypto signals here", bot: false }));
		expect(sizes([...robots, ...others], { profiles })).toEqual([6]);
	});
	it("two groups that start with the same name are two", () => {
		expect(sizes([...named(robo(6), HOUR), ...named(robo(6), HOUR, START + 90 * 24 * HOUR, 50)])).toEqual([6, 6]);
	});
	it("remembers the ones switched off, and doesn't list them", () => {
		const accounts = named(robo(8), HOUR).map((one, i) => ({ ...one, gone: i < 6 }));
		expect(all(accounts).map(doubt => [doubt.id, doubt.gone])).toEqual([[7, 6], [8, 6]]);
		expect(all(accounts.map(one => ({ ...one, gone: true })))).toEqual([]);
	});
	it("leaves out who paid, was fine or writes", () => {
		expect(sizes(named(robo(6), HOUR).map((one, i) => ({ ...one, paid: i == 0, fine: i == 1 ? START : 0 })))).toEqual([]);
		expect(sizes(named(robo(6), HOUR), { notes: [note(1, 5, 1, 0), note(2, 5, 1, 0)] })).toEqual([]);
	});
	it("one person with many names is not a family", () => {
		expect(sizes(named(robo(6), HOUR).map(one => ({ ...one, key: key(1) })))).toEqual([]);
	});
	it("ordinary people of a busy day are not one", () => {
		expect(sizes(named(["maria", "john84", "peter1990", "lucy", "satoshi21", "oldman", "kim2000"], HOUR))).toEqual([]);
	});
});

describe("what an AI model reads", () => {
	const row = (name: string, over = {}) => ({ name, domain: "nc.test", hex: name, at: 1796313600, signs: [], reasons: [], ...over });
	it("gets facts of one alone, and that the rule can be wrong", () => {
		const text = describeDoubt([row("bob", { reasons: [{ code: "same", count: 48, of: 60, text: "Buy" }] })], new Map([["bob", "I am Bob"]]), ["Buy", "x".repeat(900)]);
		expect(text).toContain("it can be wrong. 48 of its last 60 notes are the same one.");
		expect(text).toContain("Profile I am Bob");
		expect(text).toContain("Note Buy");
		expect(text).not.toContain("x".repeat(251));
	});
	it("gets some of a big group, short enough for a small model", () => {
		const names = Array.from({ length: 105 }, (_, i) => row(`name${i}`, { signs: ["clock"] }));
		const text = describeDoubt(names, new Map(names.map(one => [one.hex, "p".repeat(2000)])), Array.from({ length: 8 }, () => "n".repeat(2000)));
		expect(text).toContain("105 addresses, these are 12 of them.");
		expect(text.length).toBeLessThan(8000);
	});
	it("says apart that there are no notes and that they can't be read", () => {
		expect(describeDoubt([row("a")], new Map(), [])).toContain("no notes here");
		expect(describeDoubt([row("a")], new Map(), null)).not.toContain("notes");
	});
});
