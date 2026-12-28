// The threads that read the LMDB store, in two lanes. Every read goes first through the quick
// one, with very little time: almost all of them end there. The ones that don't start again in
// the slow lane, so a handful of heavy queries can't hold back a lookup by id. The web pages
// have their own, so a search in the dashboard never takes the turn of a client.

import path from "path";
import workerpool from "workerpool";

import { Slots, createSlots } from "../../utils.js";
import { StoreQueryOptions } from "../../../interfaces/relaystore.js";

const workersDir = path.resolve("./dist/lib/relay/workers");

const DEFAULT_READ_MS = 4000;
const QUICK_MS = 150;
const QUICK_MAX_WAITING = 500;
const SLOW_WORKERS = 2;
const SLOW_MAX_WAITING = 20;
const PAGE_WORKERS = 3;
const PAGE_MAX_WAITING = 50;
// Time a slow read gets even when it spent most of its own waiting.
const SLOW_MIN_MS = 500;

interface Lane {
	pool: workerpool.Pool;
	slots: Slots;
	maxWaiting: number;
}

interface StoreReader {
	run: <T extends { timedOut: boolean }>(method: string, args: unknown[], options: StoreQueryOptions, isCurrent?: () => boolean) => Promise<T | "busy" | "dropped">;
	readPage: <T extends { timedOut: boolean }>(args: unknown[], budgetMs: number) => Promise<T | "busy" | "dropped">;
	close: () => Promise<void>;
}

const createLane = (workers: number, maxWaiting: number): Lane =>
	({ pool: workerpool.pool(path.join(workersDir, "storeQuery.js"), { maxWorkers: workers }), slots: createSlots(workers), maxWaiting });

/**
 * Starts the readers.
 * @param quickWorkers - Threads of the quick lane, 0 to have only one slow thread.
 */
const createReader = (quickWorkers: number): StoreReader => {

	const quick = quickWorkers > 0 ? createLane(quickWorkers, QUICK_MAX_WAITING) : null;
	const slow = createLane(quick != null ? SLOW_WORKERS : 1, SLOW_MAX_WAITING);
	const pages = createLane(PAGE_WORKERS, PAGE_MAX_WAITING);

	const runIn = async <T>(lane: Lane, waitMs: number, method: string, getArgs: () => unknown[], isCurrent: () => boolean): Promise<T | "busy" | "dropped"> => {
		if (lane.slots.waiting() >= lane.maxWaiting) return "busy";
		if (!await lane.slots.acquire(Math.max(1, waitMs))) return "busy";
		try {
			if (!isCurrent()) return "dropped";
			return await lane.pool.exec(method, getArgs()) as T;
		} finally {
			lane.slots.release();
		}
	};

	/**
	 * Runs a read in a worker.
	 * @param method - Function of workers/storeQuery.ts.
	 * @param args - Its arguments, the options aside.
	 * @param options - Its options. The time budget counts from now, waiting included.
	 * @param isCurrent - Whether somebody still wants the answer, asked before starting.
	 * @returns The answer, "busy" when too many are waiting, "dropped" when nobody wants it.
	 */
	const run = async <T extends { timedOut: boolean }>(method: string, args: unknown[], options: StoreQueryOptions, isCurrent: () => boolean = () => true): Promise<T | "busy" | "dropped"> => {
		const budget = options.budgetMs ?? DEFAULT_READ_MS;
		const end = Date.now() + budget;

		const attempt = (lane: Lane, getBudget: () => number): Promise<T | "busy" | "dropped"> =>
			runIn<T>(lane, end - Date.now(), method, () => [...args, { ...options, budgetMs: getBudget() }], isCurrent);

		if (quick != null) {
			const answer = await attempt(quick, () => Math.min(QUICK_MS, budget));
			if (typeof answer == "string" || !answer.timedOut || budget <= QUICK_MS) return answer;
		}
		return attempt(slow, () => Math.max(Math.min(SLOW_MIN_MS, budget), end - Date.now()));
	};

	/** What a web page asks (store/pages.ts), with its whole time from the start. */
	const readPage = <T extends { timedOut: boolean }>(args: unknown[], budgetMs: number): Promise<T | "busy" | "dropped"> =>
		runIn<T>(pages, budgetMs, "_readPage", () => [...args, { budgetMs }], () => true);

	const close = async (): Promise<void> => {
		await Promise.all([quick, slow, pages].map(lane => lane?.pool.terminate(true)));
	};

	return { run, readPage, close };
};

export { createReader };
export type { StoreReader };
