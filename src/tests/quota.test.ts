import { describe, test, expect, vi } from "vitest";

// Unit tests: no running server, Redis or database needed.
vi.mock("../lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../lib/redis/client.js", () => ({ initRedis: vi.fn(async () => ({ setNX: vi.fn(async () => true), del: vi.fn(async () => true) })) }));
vi.mock("../lib/database/core.js", () => ({ dbMultiSelect: vi.fn(async () => []), dbSelect: vi.fn(async () => "0"), dbUpsert: vi.fn(async () => 1) }));
vi.mock("../lib/payments/core.js", () => ({ formatAccountNumber: vi.fn(), getBalance: vi.fn(), payFromBalance: vi.fn() }));
vi.mock("../lib/config/core.js", () => ({ getConfig: vi.fn(), isModuleEnabled: vi.fn() }));

import { computeQuota, GB, QuotaSettings } from "../lib/quota.js";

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
