// One holder per key inside this process (there is only one), in order of arrival.
const tails = new Map<string, Promise<void>>();

/**
 * Waits for its turn on a key. Uploads and deletes of the same file take turns, so a delete
 * can't remove the bytes between an upload finding them and writing the row that needs them.
 *
 * Order when more than one is held: `hash:` (uploads only), `name:` (a stored file),
 * `quota:`. Never the other way round.
 *
 * @param key - What to lock, as `name:<stored filename>`.
 * @returns Releases the lock. Calling it again does nothing.
 */
const acquireLock = async (key: string): Promise<() => void> => {

	const previous = tails.get(key) ?? Promise.resolve();
	let open: () => void = () => undefined;
	const held = new Promise<void>(resolve => { open = resolve; });
	const tail = previous.then(() => held);
	tails.set(key, tail);
	await previous;

	return () => {
		open();
		if (tails.get(key) === tail) tails.delete(key);
	};
};

export { acquireLock };
