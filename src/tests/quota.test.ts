import { describe, test, expect, vi } from "vitest";

// Unit tests: no running server, Redis or database needed.
vi.mock("../lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../lib/redis/client.js", () => ({ initRedis: vi.fn(async () => ({ setNX: vi.fn(async () => true), del: vi.fn(async () => true) })) }));
const db = vi.hoisted(() => ({ used: "0" }));
vi.mock("../lib/database/core.js", () => ({ dbMultiSelect: vi.fn(async () => []), dbSelect: vi.fn(async () => db.used), dbUpsert: vi.fn(async () => 1) }));
vi.mock("../lib/payments/core.js", () => ({ formatAccountNumber: vi.fn(), getBalance: vi.fn(), payFromBalance: vi.fn() }));
vi.mock("../lib/config/core.js", () => ({
	getConfig: vi.fn((_host: string | null, keys: string[]) => ({ "media.quota.enabled": true, "media.quota.anonymousGB": 1, "media.quota.registeredGB": 5, "media.quota.pricePerGbMonth": 500 } as any)[keys.join(".")]),
	isModuleEnabled: vi.fn(),
}));

import { checkUploadQuota, computeQuota, GB, QuotaSettings, reserveUploadQuota } from "../lib/quota.js";

const settings: QuotaSettings = { enabled: true, anonymousGB: 1, registeredGB: 5, pricePerGbMonth: 500 };
const now = new Date("2026-12-20T12:00:00Z");
const days = (n: number) => new Date(now.getTime() + n * 24 * 60 * 60 * 1000);

describe("Storage quota", () => {

	test("free storage depends on having an address", () => {
		expect(computeQuota(0, false, settings, null, now).limit).toBe(1 * GB);
		expect(computeQuota(0, true, settings, null, now).limit).toBe(5 * GB);
	});

	test("under the limit nothing is due", () => {
		const q = computeQuota(4 * GB, true, settings, null, now);
		expect(q.needGb).toBe(0);
		expect(q.due).toBe(0);
	});

	test("over the limit, whole GB past the free storage are due", () => {
		const q = computeQuota(5 * GB + 1, true, settings, null, now);
		expect(q.needGb).toBe(1);
		expect(q.due).toBe(500);
		expect(computeQuota(7.5 * GB, true, settings, null, now).due).toBe(1500);
	});

	test("a key without an address can't pay", () => {
		const q = computeQuota(2 * GB, false, settings, null, now);
		expect(q.needGb).toBe(1);
		expect(q.due).toBe(0);
	});

	test("paid extra counts while it runs", () => {
		const q = computeQuota(6 * GB, true, settings, { extrabytes: 2 * GB, paiduntil: days(10) }, now);
		expect(q.limit).toBe(7 * GB);
		expect(q.due).toBe(0);
		expect(q.paidUntil).toBe(days(10).toISOString());
	});

	test("lapsed extra doesn't count", () => {
		const q = computeQuota(6 * GB, true, settings, { extrabytes: 2 * GB, paiduntil: days(-1) }, now);
		expect(q.extra).toBe(0);
		expect(q.limit).toBe(5 * GB);
		expect(q.due).toBe(500);
		expect(q.paidUntil).toBeNull();
	});

	test("paying again discounts what is left of the running period", () => {
		// 1 GB paid with half the period left is worth 250 sats; 3 GB are now needed.
		const q = computeQuota(7.5 * GB, true, settings, { extrabytes: 1 * GB, paiduntil: days(15) }, now);
		expect(q.needGb).toBe(3);
		expect(q.due).toBe(1500 - 250);
	});
});

describe("Uploads sent at once", () => {

	test("they can't share the same room", async () => {
		db.used = String(0.5 * GB);
		const results = await Promise.all([1, 2, 3].map(() => reserveUploadQuota("k", 0.3 * GB, "")));
		expect(results.map(r => r.refusal == null)).toEqual([true, false, false]);

		// The first one failed: its room is free again, once.
		results[0].release();
		results[0].release();
		expect(await checkUploadQuota("k", 0.5 * GB, "")).toBeNull();
		expect(await checkUploadQuota("k", 0.6 * GB, "")).toContain("Storage full");
	});

	test("each key has its own", async () => {
		db.used = "0";
		const a = await reserveUploadQuota("a", 0.9 * GB, "");
		const b = await reserveUploadQuota("b", 0.9 * GB, "");
		expect([a.refusal, b.refusal]).toEqual([null, null]);
		a.release();
		b.release();
	});
});
