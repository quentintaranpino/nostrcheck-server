import { describe, expect, it } from "vitest";
import { buildTrust, findDoubts } from "../src/lib/doubtrules.js";
import { AccountSigns, DoubtAccount } from "../src/interfaces/doubts.js";

const HOUR = 3600;
const START = 1796000000;
const key = (n: number): string => n.toString(16).padStart(64, "0");
const account = (id: number, name: string, at: number = START + id * 40 * 24 * HOUR, safe: boolean = false): DoubtAccount => ({ id, key: key(id), name, at, safe });
const signs = (some: Partial<AccountSigns> = {}): AccountSigns => ({ reports: [], mutes: [], notes: [], abouts: [], ...some });

// The admin follows 1000 to 1009, and all of those follow 2000 and 2001.
const ADMIN = key(999);
const friends = Array.from({ length: 10 }, (_, i) => key(1000 + i));
const trust = buildTrust([ADMIN], new Map([[ADMIN, friends], ...friends.map(friend => [friend, [key(2000), key(2001)]] as [string, string[]])]));
const report = (by: string, about: number, type: string = "spam") => ({ by, about: key(about), type });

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
		expect(found({ notes: [{ key: key(1), count: 60, same: 48, crowd: 0 }] })).toEqual(["same"]);
		expect(found({ notes: [{ key: key(1), count: 60, same: 10, crowd: 10 }] })).toEqual(["crowd"]);
		expect(found({ notes: [{ key: key(1), count: 60, same: 5, crowd: 0 }] })).toEqual([]);
	});
	it("leaves out the checked ones and the ones an admin follows", () => {
		const loud = (id: number) => ({ notes: [{ key: key(id), count: 60, same: 60, crowd: 0 }] });
		expect(found(loud(1), [account(1, "somebody", START, true)])).toEqual([]);
		expect(found(loud(1000), [account(1000, "friend")])).toEqual([]);
	});
	it("asks for more when the person is known", () => {
		const accounts = [account(2000, "known")];
		expect(found({ reports: [report(friends[0], 2000), report(friends[1], 2000)] }, accounts)).toEqual([]);
		expect(found({ reports: friends.slice(0, 3).map(friend => report(friend, 2000)) }, accounts)).toEqual(["reports"]);
	});
});

describe("accounts made by the same hand", () => {
	const families = (accounts: DoubtAccount[], some: Partial<AccountSigns> = {}) => {
		const groups: Record<string, number> = {};
		for (const doubt of findDoubts(accounts, signs(some), trust)) groups[`${doubt.family} ${doubt.signs.join()}`] = (groups[`${doubt.family} ${doubt.signs.join()}`] || 0) + 1;
		return groups;
	};
	const named = (names: string[], gap: number) => names.map((name, i) => account(i + 1, name, START + i * gap));

	it("the same name with another number, in the same days", () => {
		const names = Array.from({ length: 6 }, (_, i) => `robo${100 + i}`);
		expect(families(named(names, HOUR))).toEqual({ "robo100 numbered": 6 });
		expect(families(named(names, 30 * 24 * HOUR))).toEqual({});
	});
	it("random letters", () => {
		expect(families(named(["scux2uwn8y1xx6", "scf5foaaf033bu", "sc4blzilydl7r9", "sc3nakapegt0y6", "sc2e54h2iftidu"], HOUR))).toEqual({ "scux2uwn8y1xx6 random": 5 });
	});
	it("one every six hours to the second, and later the ones with the same words", () => {
		const clock = named(["quietecho789", "hollowember802", "neonraven824", "velvetbasil349", "rustydrift283"], 6 * HOUR + 2);
		const late = account(9, "quietraven555", START + 40 * HOUR);
		expect(families([...clock, late, account(10, "velocity303", START + 50 * HOUR)])).toEqual({ "quietecho789 words,clock": 6 });
	});
	it("the same text in the profile, also when they write", () => {
		const accounts = named(["ana", "bruno", "carla", "david", "elena"], HOUR);
		const abouts = accounts.map(({ key }) => ({ key, text: "Best  crypto signals here" }));
		expect(families(accounts, { abouts, notes: accounts.map(({ key }) => ({ key, count: 30, same: 2, crowd: 0 })) })).toEqual({ "ana about": 5 });
	});
	it("one person with many names is not a family", () => {
		expect(families(named(Array.from({ length: 6 }, (_, i) => `robo${100 + i}`), HOUR).map(one => ({ ...one, key: key(1) })))).toEqual({});
	});
	it("ordinary people of a busy day are not one", () => {
		expect(families(named(["maria", "john84", "peter1990", "lucy", "satoshi21", "oldman", "kim2000"], HOUR))).toEqual({});
	});
});
