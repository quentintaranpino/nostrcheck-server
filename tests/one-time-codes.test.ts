import { beforeEach, describe, expect, it, vi } from "vitest";

// Redis, the database and the direct message are in memory.
const state = vi.hoisted(() => ({ redis: new Map<string, string>(), sent: "", rows: [] as any[] }));

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../src/lib/redis/client.js", () => ({ initRedis: async () => ({
	get: async (key: string) => state.redis.get(key) ?? null,
	set: async (key: string, value: string) => { state.redis.set(key, value); return true; },
	del: async (key: string) => state.redis.delete(key),
	incrementWithExpire: async (key: string) => { const count = Number(state.redis.get(key) || 0) + 1; state.redis.set(key, String(count)); return count; },
}) }));
vi.mock("../src/lib/database/core.js", () => ({
	dbMultiSelect: async (fields: string[]) => fields[0].startsWith("COUNT") ? [{ total: state.rows.length, pending: state.rows.filter(row => row.pending).length }] : state.rows.filter(row => fields[0] != "active" || !row.pending),
	dbSelect: async () => "", dbUpdate: async () => true,
}));
vi.mock("../src/lib/nostr/NIP04.js", () => ({ sendMessage: vi.fn(), deliverMessage: async (text: string) => { state.sent = text.match(/^\d{6}/)?.[0] || ""; return [{ relay: "wss://one.test", ok: true }, { relay: "wss://two.test", ok: false }]; } }));
vi.mock("../src/lib/nostr/NIP98.js", () => ({ isNIP98Valid: vi.fn() }));
vi.mock("../src/lib/blossom/BUD11.js", () => ({ isBUD11AuthValid: vi.fn() }));
vi.mock("../src/lib/security/banned.js", () => ({ isEntityBanned: async () => false }));
vi.mock("../src/lib/security/ips.js", () => ({ getClientInfo: () => ({ ip: "" }) }));

import { generateOTC, isPubkeyValid, verifyOTC } from "../src/lib/authorization.js";

const KEY = "a".repeat(64);
const OTHER = "b".repeat(64);
const SENT = [{ relay: "wss://one.test", ok: true }, { relay: "wss://two.test", ok: false }];
const wrong = (): string => state.sent == "123456" ? "654321" : "123456";

describe("one-time codes", () => {

	beforeEach(() => {
		state.redis.clear();
		state.rows = [{ id: 1, active: 1 }];
	});

	it("is good once, for its own key", async () => {
		expect(await generateOTC("site.test", KEY, "10.0.0.1")).toEqual(SENT);
		expect(await verifyOTC(state.sent, OTHER, "10.0.0.1")).toBe("");
		expect(await verifyOTC(state.sent, KEY.toUpperCase(), "10.0.0.9")).toBe(KEY);
		expect(await verifyOTC(state.sent, KEY, "10.0.0.1")).toBe("");
	});

	it("without a key, works only from the address that asked for it", async () => {
		await generateOTC("site.test", KEY, "10.0.0.1");
		expect(await verifyOTC(state.sent, undefined, "10.0.0.2")).toBe("");
		expect(await verifyOTC(state.sent, undefined, "10.0.0.1")).toBe(KEY);
	});

	it("stops after ten wrong codes, a new code doesn't start the count again", async () => {
		await generateOTC("site.test", KEY, "10.0.0.1");
		for (let i = 0; i < 6; i++) expect(await verifyOTC(wrong(), KEY, "10.0.0.1")).toBe("");
		await generateOTC("site.test", KEY, "10.0.0.1");
		for (let i = 0; i < 4; i++) expect(await verifyOTC(wrong(), KEY, "10.0.0.1")).toBe("");
		expect(await verifyOTC(state.sent, KEY, "10.0.0.1")).toBe("");
		expect(await generateOTC("site.test", KEY, "10.0.0.1")).toBe(false);
	});

	it("somebody else getting it wrong doesn't leave its owner out", async () => {
		await generateOTC("site.test", KEY, "10.0.0.1");
		for (let i = 0; i < 12; i++) await verifyOTC(wrong(), KEY, "10.0.0.66");
		expect(await verifyOTC(state.sent, KEY, "10.0.0.1")).toBe(KEY);
	});

	it("thirty wrong ones from many addresses stop them all", async () => {
		await generateOTC("site.test", KEY, "10.0.0.1");
		for (let i = 0; i < 31; i++) await verifyOTC(wrong(), KEY, `10.0.1.${i}`);
		expect(await verifyOTC(state.sent, KEY, "10.0.0.1")).toBe("");
		expect(await generateOTC("site.test", KEY, "10.0.0.1")).toBe(false);
	});

	it("a right code clears the count", async () => {
		await generateOTC("site.test", KEY);
		for (let i = 0; i < 9; i++) await verifyOTC(wrong(), KEY);
		expect(await verifyOTC(state.sent, KEY)).toBe(KEY);
		expect(state.redis.size).toBe(0);
	});

	it("asked for again at once, the code on its way still works and no other is sent", async () => {
		await generateOTC("site.test", KEY, "10.0.0.1");
		const first = state.sent;
		state.sent = "";
		expect(await generateOTC("site.test", KEY, "10.0.0.2")).toEqual(SENT);
		expect(state.sent).toBe("");
		expect(await verifyOTC(first, undefined, "10.0.0.2")).toBe(KEY);
	});

	it("refuses anything that isn't a code", async () => {
		await generateOTC("site.test", KEY, "10.0.0.1");
		for (const value of ["", null, undefined, {}, [state.sent]]) expect(await verifyOTC(value, KEY)).toBe("");
	});
});

describe("isPubkeyValid with an unfinished registration", () => {
	it("treats the key as a guest, not as a deactivated account", async () => {
		state.rows = [{ id: 1, active: 0, pending: true }];
		expect(await isPubkeyValid(KEY, false, false, true)).toBe(true);
		expect(await isPubkeyValid(KEY, false, true, true)).toBe(false);
	});
	it("still refuses an account switched off by an admin", async () => {
		state.rows = [{ id: 1, active: 0 }, { id: 2, active: 0, pending: true }];
		expect(await isPubkeyValid(KEY, false, false, true)).toBe(false);
	});
});
