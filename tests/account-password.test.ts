import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Redis, the database and the direct message are in memory. The hashes and the signatures are real.
const state = vi.hoisted(() => ({ redis: new Map<string, string>(), sent: "", rows: [] as any[], banned: "", ipBanned: false, module: true, logs: [] as string[] }));

vi.mock("../src/lib/logger.js", () => {
	const log = (...args: unknown[]): void => { state.logs.push(args.map(String).join(" ")); };
	return { logger: { debug: log, info: log, warn: log, error: log }, logRepeated: vi.fn(), logMeasure: vi.fn() };
});
vi.mock("../src/lib/redis/client.js", () => ({ initRedis: async () => ({
	get: async (key: string) => state.redis.get(key) ?? null,
	set: async (key: string, value: string) => { state.redis.set(key, value); return true; },
	setNX: async (key: string, value: string) => { if (state.redis.has(key)) return false; state.redis.set(key, value); return true; },
	del: async (key: string) => state.redis.delete(key),
	incrementWithExpire: async (key: string) => { const count = Number(state.redis.get(key) || 0) + 1; state.redis.set(key, String(count)); return count; },
}) }));
vi.mock("../src/lib/database/core.js", () => ({
	dbMultiSelect: async (fields: string[], _table: string, where: string, values: any[]) => {
		if (fields[0].startsWith("MAX(")) return [{ sessionsfrom: Math.max(0, ...state.rows.filter(row => row.hex == values[0]).map(row => row.sessionsfrom || 0)) }];
		const field = where.startsWith("username") ? "username" : "hex";
		const rows = state.rows.filter(row => row[field] == values[0] && (!where.includes("active = 1 AND") || (row.active == 1 && row.pendingotc == 0)));
		return fields[0].startsWith("COUNT") ? [{ total: rows.length, pending: rows.filter(row => row.active == 0 && row.pendingotc == 1).length }] : rows;
	},
	dbSelect: async () => "",
	dbUpdate: async (_table: string, fields: any, _where: string[], values: any[]) => {
		const rows = state.rows.filter(row => row.hex == values[0]);
		rows.forEach(row => Object.assign(row, fields));
		return rows.length > 0;
	},
}));
vi.mock("../src/lib/nostr/NIP04.js", () => ({ sendMessage: vi.fn(), deliverMessage: async (text: string) => { state.sent = text.match(/^\d{6}/)?.[0] || ""; return [{ relay: "wss://one.test", ok: true }]; } }));
vi.mock("../src/lib/blossom/BUD11.js", () => ({ isBUD11AuthValid: vi.fn() }));
vi.mock("../src/lib/security/banned.js", () => ({ isEntityBanned: async (id: string) => id == state.banned }));
vi.mock("../src/lib/security/ips.js", () => ({ getClientInfo: () => ({ ip: "10.0.0.1" }), isIpAllowed: async () => ({ ip: "10.0.0.1", banned: state.ipBanned, comments: "" }) }));
vi.mock("../src/lib/utils.js", () => ({ getHostInfo: (host: string) => ({ hostname: host }) }));
vi.mock("../src/lib/config/core.js", () => ({
	getConfig: (_tenant: unknown, keys: string[]) => ({ "register.minPasswordLength": 12, "session.secret": "a test secret", "session.maxAge": 3600000, "server.host": "site.test", environment: "production" } as Record<string, unknown>)[keys.join(".")],
	isModuleEnabled: () => state.module,
}));

import { confirmPassword, confirmSettings, signOutOthers, updatePassword } from "../src/controllers/confirm.js";
import { authTokenLeft, generateAuthToken, getPasswordHashes, getPasswordUser, isPasswordOf, readAuthToken } from "../src/lib/authorization.js";
import { hashString } from "../src/lib/hash.js";
import { passwordProblem } from "../src/lib/password.js";
import { isPasswordOpen, isSettingsOpen, openSettings } from "../src/lib/settings-lock.js";

const SECRET = generateSecretKey();
const KEY = getPublicKey(SECRET);
const OTHER = getPublicKey(generateSecretKey());
const NEW = "a new long password";
const CONFIRM = "/api/v2/account/password/confirm";

const as = (identifier: string | undefined): any => ({ identifier });
const call = async (endpoint: typeof updatePassword, session: any, body: unknown, path = ""): Promise<{ code: number; body: any }> => {
	const answer = { code: 0, body: null as any };
	const res: any = { getHeader: () => undefined, cookie: (name: string, value: string) => { if (name == "authkey") cookie = value; }, status: (code: number) => { answer.code = code; return res; }, send: (value: any) => { answer.body = value; return res; } };
	await endpoint({ session, body, hostname: "site.test", method: "POST", path, headers: {}, cookies: {} } as any, res);
	return answer;
};
let cookie = "";
let seq = 0;
const signed = (path: string, secret = SECRET): object => finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags: [["u", `https://site.test${path}`], ["method", "POST"], ["n", String(seq++)]], content: "" }, secret);

describe("what can be a password", () => {
	it("refuses the key, the short and the ones bcrypt would cut", () => {
		expect(passwordProblem(NEW, 12)).toBe("");
		for (const key of ["nsec1abcdefghijkl", " NSEC1ABCDEFGHIJKL", "nostr:nsec1abcdefghijkl", "aB".repeat(32)]) expect(passwordProblem(key, 12)).toMatch(/secret key/);
		expect(passwordProblem("short", 12)).toMatch(/12/);
		expect(passwordProblem("a".repeat(72), 12)).toBe("");
		expect(passwordProblem("a".repeat(73), 12)).toMatch(/long/);
		expect(passwordProblem("ñ".repeat(37), 12)).toMatch(/long/);
		for (const value of ["", undefined, null, 1, {}, [NEW]]) expect(passwordProblem(value, 0)).not.toBe("");
	});
});

describe("the password from the account", () => {

	beforeEach(async () => {
		state.redis.clear();
		Object.assign(state, { banned: "", ipBanned: false, module: true, logs: [] });
		const row = { active: 1, pendingotc: 0, allowed: 0 };
		state.rows = [
			{ ...row, id: 1, hex: KEY, username: "bob", password: await hashString("first password", "password", 4) },
			{ ...row, id: 2, hex: KEY, username: "bobby", password: await hashString("second password", "password", 4) },
			{ ...row, id: 3, hex: KEY, username: "later", active: 0, pendingotc: 1, password: await hashString("third password", "password", 4) },
			{ ...row, id: 4, hex: OTHER, username: "eve", password: await hashString("eve's password", "password", 4) },
		];
	});

	it("being signed in is not enough, to change it or to remove it", async () => {
		const before = state.rows.map(row => row.password);
		for (const body of [{ password: NEW }, { remove: true }]) expect(await call(updatePassword, as(KEY), body)).toMatchObject({ code: 403, body: { confirm: true } });
		expect(state.rows.map(row => row.password)).toEqual(before);
		expect((await call(updatePassword, as(undefined), { password: NEW })).code).toBe(401);
	});

	it("changes every address of the key, once per confirmation, and nobody else's", async () => {
		const session = as(KEY);
		expect((await call(confirmPassword, session, { password: "second password" })).code).toBe(200);
		expect((await call(updatePassword, session, { password: NEW, pubkey: OTHER, hex: OTHER })).code).toBe(200);
		for (const old of ["first password", "second password", "third password"]) {
			expect(await isPasswordOf(KEY, old)).toBe(false);
			for (const name of ["bob", "bobby"]) expect(await getPasswordUser(name, old, false)).toBe("");
		}
		for (const name of ["bob", "bobby"]) expect(await getPasswordUser(name, NEW, false)).toBe(KEY);
		// The unfinished one has the new one too, for when it is finished.
		expect(state.rows[2].password).toBe(state.rows[0].password);
		expect(await getPasswordUser("eve", "eve's password", false)).toBe(OTHER);
		expect((await call(updatePassword, session, { remove: true })).code).toBe(403);
		expect(state.logs.join("\n")).not.toContain(NEW);
	});

	it("removed, nothing signs in, not even an empty one", async () => {
		const session = as(KEY);
		await call(confirmPassword, session, signed(CONFIRM));
		expect((await call(updatePassword, session, { remove: true })).code).toBe(200);
		expect(state.rows.slice(0, 3).map(row => row.password)).toEqual(["", "", ""]);
		expect(await getPasswordHashes(KEY)).toEqual([]);
		for (const value of ["", " ", "first password", "second password"]) {
			expect(await isPasswordOf(KEY, value)).toBe(false);
			expect(await getPasswordUser("bob", value, false)).toBe("");
		}
		expect((await call(confirmPassword, session, { password: "" })).code).toBe(403);
	});

	it("sets the first one, with a code", async () => {
		state.rows.forEach(row => { row.password = ""; });
		const session = as(KEY);
		expect((await call(confirmPassword, session, { send: true })).code).toBe(200);
		expect((await call(confirmPassword, session, { otc: "000000" })).code).toBe(403);
		expect((await call(confirmPassword, session, { otc: state.sent })).code).toBe(200);
		expect((await call(updatePassword, session, { password: NEW })).code).toBe(200);
		expect(await isPasswordOf(KEY, NEW)).toBe(true);
	});

	it("an empty password is a mistake, not a way to remove it", async () => {
		const session = as(KEY);
		await call(confirmPassword, session, signed(CONFIRM));
		for (const body of [{}, undefined, { password: "" }, { remove: "true" }, { password: "nsec1abcdefghijklm" }, { password: "short" }]) expect((await call(updatePassword, session, body)).code).toBe(422);
		expect(await isPasswordOf(KEY, "first password")).toBe(true);
	});

	it("takes only a signature of the same key made for this, and once", async () => {
		const wrong = [signed("/login"), signed("/settings/confirm"), signed(CONFIRM, generateSecretKey()), {}];
		for (const body of wrong) {
			const session = as(KEY);
			expect((await call(confirmPassword, session, body)).code).toBe(403);
			expect(isPasswordOpen({ session } as any)).toBe(false);
		}
		const event = signed(CONFIRM);
		expect((await call(confirmPassword, as(KEY), { ...event })).code).toBe(200);
		expect((await call(confirmPassword, as(KEY), { ...event })).code).toBe(403);
	});

	it("doesn't open the settings, nor the settings this", async () => {
		state.rows[0].allowed = state.rows[1].allowed = 1;
		const session = as(KEY);
		await call(confirmPassword, session, signed(CONFIRM));
		expect(isSettingsOpen({ session } as any)).toBe(false);
		expect((await call(confirmSettings, session, signed(CONFIRM))).code).toBe(403);
		expect(isSettingsOpen({ session } as any)).toBe(false);

		const admin = as(KEY);
		expect((await call(confirmSettings, admin, signed("/settings/confirm"))).code).toBe(200);
		expect(isSettingsOpen({ session: admin } as any)).toBe(true);
		expect((await call(updatePassword, admin, { password: NEW })).code).toBe(403);
	});

	it("signs out the other browsers with a new password, and this one goes on", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const [other, theirs] = [generateAuthToken(KEY, false, true), generateAuthToken(OTHER, false)];
			expect(Math.round(authTokenLeft(other) / 86400000)).toBe(30);
			vi.advanceTimersByTime(5000);
			const session = as(KEY);
			await call(confirmPassword, session, { password: "first password" });
			expect((await call(updatePassword, session, { password: NEW })).code).toBe(200);
			expect(await readAuthToken(other)).toBeNull();
			expect((await readAuthToken(cookie))?.identifier).toBe(KEY);
			expect((await readAuthToken(theirs))?.identifier).toBe(OTHER);

			const before = cookie;
			vi.advanceTimersByTime(5000);
			expect((await call(signOutOthers, as(KEY), {})).code).toBe(200);
			expect(await readAuthToken(before)).toBeNull();
			expect((await readAuthToken(cookie))?.identifier).toBe(KEY);
			expect((await call(signOutOthers, as(undefined), {})).code).toBe(401);
		} finally { vi.useRealTimers(); }
	});

	it("keeps the settings for admins", async () => {
		const session = as(KEY);
		expect((await call(confirmSettings, session, { password: "first password" })).code).toBe(401);
		expect(session.settingsOpen).toBeUndefined();
	});

	it("runs out, and is only for the key that confirmed", () => {
		const session = as(KEY);
		openSettings({ session } as any, 0);
		expect(isPasswordOpen({ session } as any, 0)).toBe(false);
		session.passwordOpen = { key: KEY, until: 1000 };
		expect(isPasswordOpen({ session } as any, 999)).toBe(true);
		expect(isPasswordOpen({ session } as any, 1000)).toBe(false);
		session.identifier = OTHER;
		expect(isPasswordOpen({ session } as any, 0)).toBe(false);
	});

	it("refuses banned addresses, banned keys and a site without web", async () => {
		const session = { ...as(KEY), passwordOpen: { key: KEY, until: Date.now() + 60000 } };
		state.ipBanned = true;
		expect((await call(updatePassword, session, { password: NEW })).code).toBe(403);
		Object.assign(state, { ipBanned: false, module: false });
		expect((await call(updatePassword, session, { password: NEW })).code).toBe(403);
		Object.assign(state, { module: true, banned: KEY });
		expect((await call(updatePassword, session, { password: NEW })).code).toBe(401);
		expect(await isPasswordOf(KEY, "first password")).toBe(true);
	});
});
