import { beforeEach, describe, expect, it, vi } from "vitest";

const { config } = vi.hoisted(() => ({ config: { autoLogin: false } }));
vi.mock("../src/lib/config/core.js", () => ({ getConfig: (_tenant: unknown, keys: string[]) => (config as Record<string, unknown>)[keys[0]] }));

import { isSettingsOpen, needSettingsOpen, needSettingsOpenForSome, openSettings } from "../src/lib/settings-lock.js";

const MINUTE = 60 * 1000;
type Fake = Parameters<typeof isSettingsOpen>[0];
const request = (more: object = {}): Fake => ({ session: { identifier: "a" }, cookies: { authkey: "x" }, headers: {}, body: {}, ...more }) as unknown as Fake;
const run = (guard: typeof needSettingsOpen, req: Fake): number => {
	let code = 200;
	const res = { status: (n: number) => { code = n; return res; }, send: () => res } as unknown as Parameters<typeof needSettingsOpen>[1];
	guard(req, res, () => undefined);
	return code;
};

describe("the settings ask to confirm it's you", () => {
	beforeEach(() => { config.autoLogin = false; });
	it("are closed until the key confirms, and stay open while they are used", () => {
		const req = request();
		expect(isSettingsOpen(req, 0)).toBe(false);
		openSettings(req, 0);
		expect(isSettingsOpen(req, 29 * MINUTE)).toBe(true);
		expect(isSettingsOpen(req, 58 * MINUTE)).toBe(true);
		expect(isSettingsOpen(req, 89 * MINUTE)).toBe(false);
	});
	it("close when another key signs in", () => {
		const req = request();
		openSettings(req);
		req.session.identifier = "b";
		expect(isSettingsOpen(req)).toBe(false);
	});
	it("don't ask when auto-login is on", () => {
		config.autoLogin = true;
		expect(isSettingsOpen(request())).toBe(true);
	});
	it("refuse to save while closed, except to a request that is signed", () => {
		expect(run(needSettingsOpen, request())).toBe(403);
		expect(run(needSettingsOpen, request({ headers: { authorization: "Nostr abc" } }))).toBe(403);
		expect(run(needSettingsOpen, request({ cookies: {}, headers: { authorization: "Nostr abc" } }))).toBe(200);
		const req = request();
		openSettings(req);
		expect(run(needSettingsOpen, req)).toBe(200);
	});
	it("leave the tables of the dashboard alone", () => {
		expect(run(needSettingsOpenForSome, request({ body: { table: "filesData" } }))).toBe(200);
		expect(run(needSettingsOpenForSome, request({ body: { table: "constructor" } }))).toBe(200);
		expect(run(needSettingsOpenForSome, request({ body: { table: "pluginsData" } }))).toBe(403);
	});
	it("ask before somebody is made an admin, and not for the rest of an account", () => {
		const update = (field: string): number => run(needSettingsOpenForSome, request({ body: { table: "registeredData", field, value: 1 } }));
		for (const field of ["allowed", "hex", "pubkey", "password"]) expect(update(field)).toBe(403);
		for (const field of ["active", "username", "comments"]) expect(update(field)).toBe(200);
		const insert = (row: object): number => run(needSettingsOpenForSome, request({ body: { table: "registeredData", row } }));
		expect(insert({ username: "x", hex: "a", allowed: 0 })).toBe(200);
		expect(insert({ username: "x", hex: "a", allowed: 1 })).toBe(403);
		expect(insert({ username: "x", hex: "a", allowed: "1" })).toBe(403);
		expect(insert({ username: "x", hex: "a", password: "y" })).toBe(403);
	});
});
