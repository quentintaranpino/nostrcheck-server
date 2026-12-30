import { Options } from "express-rate-limit";
import { beforeEach, describe, expect, it, vi } from "vitest";

const redis = vi.hoisted(() => ({ up: true, counts: new Map<string, number>(), stopped: new Map<string, number>() }));
vi.mock("../src/lib/redis/client.js", () => ({ initRedis: async () => ({
	durableIncrement: async (key: string) => {
		if (!redis.up) return null;
		redis.counts.set(key, (redis.counts.get(key) || 0) + 1);
		return { count: redis.counts.get(key), left: 1000 };
	},
	durableDecrement: async (key: string) => { if (redis.up) redis.counts.set(key, Math.max(0, (redis.counts.get(key) || 0) - 1)); return redis.up; },
	durableDel: async (key: string) => redis.counts.delete(key),
	durableZAdd: async (_key: string, members: { score: number, value: string }[]) => { members.forEach(one => redis.stopped.set(one.value, one.score)); return true; },
	durableZDue: async (_key: string, max: number) => [...redis.stopped].filter(([, at]) => at <= max).map(([value]) => value),
	durableZRem: async (_key: string, members: string[]) => { members.forEach(one => redis.stopped.delete(one)); return true; },
	durableZCard: async () => redis.stopped.size,
}) }));

import { countStopped, keptCounts, noteStopped } from "../src/lib/security/keptlimits.js";

const DAY = 24 * 60 * 60 * 1000;
const started = (name: string) => {
	const store = keptCounts(name);
	store.init?.({ windowMs: DAY } as Options);
	return store;
};

beforeEach(() => { redis.up = true; redis.counts.clear(); redis.stopped.clear(); vi.useRealTimers(); });

describe("the limits of registering", () => {
	it("go on counting after a restart", async () => {
		await started("day").increment("a");
		expect((await started("day").increment("a")).totalHits).toBe(2);
	});

	it("count each limit and each connection apart, and give back what failed", async () => {
		const day = started("day");
		await day.increment("a");
		expect((await started("month").increment("a")).totalHits).toBe(1);
		expect((await day.increment("b")).totalHits).toBe(1);
		await day.decrement("a");
		expect((await day.increment("a")).totalHits).toBe(1);
	});

	it("go on in memory when Redis doesn't answer", async () => {
		redis.up = false;
		const day = started("day");
		await day.increment("a");
		expect((await day.increment("a")).totalHits).toBe(2);
	});

	it("count a whole month in memory too, a timer can't wait that long", async () => {
		redis.up = false;
		const month = keptCounts("month");
		month.init?.({ windowMs: 30 * DAY } as Options);
		await month.increment("a");
		await new Promise(resolve => setTimeout(resolve, 20));
		expect((await month.increment("a")).totalHits).toBe(2);
	});

	it("count a stopped connection once, for a day", async () => {
		await noteStopped("a");
		await noteStopped("a");
		await noteStopped("b");
		expect(await countStopped()).toBe(2);
		vi.useFakeTimers({ now: Date.now() + DAY + 1000 });
		expect(await countStopped()).toBe(0);
	});
});
