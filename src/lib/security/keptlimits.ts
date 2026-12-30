import { MemoryStore, Options, Store } from "express-rate-limit";

import { initRedis } from "../redis/client.js";

const redisCore = await initRedis(0, false);

const DAY_MS = 24 * 60 * 60 * 1000;
// A timer can't wait longer than this: past it, it fires all the time and nothing is counted.
const MAX_TIMER_MS = 2 ** 31 - 1;
const STOPPED_KEY = "register-stopped";

/**
 * Counts of a limit that lasts days: in Redis, so a restart doesn't forgive anyone.
 * Without Redis it counts in memory meanwhile.
 * @param name - What it counts, one name per limit.
 */
const keptCounts = (name: string): Store => {
	const memory = new MemoryStore();
	const redisKey = (key: string): string => `limit:${name}:${key}`;
	let windowMs = DAY_MS;
	return {
		prefix: `${name}:`,
		init: (options: Options): void => { windowMs = options.windowMs; memory.init({ ...options, windowMs: Math.min(windowMs, MAX_TIMER_MS) }); },
		increment: async (key: string) => {
			const kept = await redisCore.durableIncrement(redisKey(key), windowMs);
			return kept ? { totalHits: kept.count, resetTime: new Date(Date.now() + kept.left) } : memory.increment(key);
		},
		decrement: async (key: string): Promise<void> => { if (!await redisCore.durableDecrement(redisKey(key))) await memory.decrement(key); },
		resetKey: async (key: string): Promise<void> => { await redisCore.durableDel(redisKey(key)); await memory.resetKey(key); },
	};
};

/** Remembers for a day that a connection was not let register. */
const noteStopped = async (connection: string): Promise<void> => {
	await redisCore.durableZAdd(STOPPED_KEY, [{ score: Date.now(), value: connection }]);
};

/** How many connections were not let register in the last 24 hours. */
const countStopped = async (): Promise<number> => {
	await redisCore.durableZRem(STOPPED_KEY, await redisCore.durableZDue(STOPPED_KEY, Date.now() - DAY_MS, 1000));
	return redisCore.durableZCard(STOPPED_KEY);
};

export { keptCounts, noteStopped, countStopped };
