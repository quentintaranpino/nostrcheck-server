import { logger } from "./logger.js";

const WAIT_MS = 150;
const known = new Map<string, unknown>();
const reading = new Map<string, Promise<unknown>>();

/**
 * A figure a page shows but should not wait for. The first query after a quiet while reads
 * from disk and takes seconds: past the wait it gets the last value there was, and the new
 * one is there for the next page. Only the very first reading is waited for.
 * @param name - What it is, one name per figure.
 * @param read - Reads it.
 * @param waitMs - How long a page waits for it.
 */
const lastKnown = async <T>(name: string, read: () => Promise<T>, waitMs: number = WAIT_MS): Promise<T> => {
	let current = reading.get(name) as Promise<T> | undefined;
	if (!current) {
		current = read()
			.then(value => { known.set(name, value); return value; })
			.finally(() => { reading.delete(name); });
		reading.set(name, current);
	}
	if (!known.has(name)) return current;

	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<T>(resolve => { timer = setTimeout(() => resolve(known.get(name) as T), waitMs); });
	const answer = current.catch(error => {
		logger.warn(`lastKnown - Could not read ${name}, showing the last one: ${error}`);
		return known.get(name) as T;
	});
	try {
		return await Promise.race([answer, late]);
	} finally {
		clearTimeout(timer);
	}
};

export { lastKnown };
