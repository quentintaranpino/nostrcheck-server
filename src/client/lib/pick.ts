/**
 * Selecting with Shift, shared by the lists of the site: everything from the
 * last one picked to the one clicked, but what was unticked by hand on the way
 * stays unticked. It is out until it is picked again or the selection starts over.
 */
interface Picking<K> {
	// One was ticked or unticked by itself.
	note: (key: K, on: boolean) => void;
	// What a Shift click adds, or null when there is nothing to start from.
	range: (keys: K[], key: K) => K[] | null;
	// The selection starts over.
	forget: () => void;
}

const createPicking = <K>(): Picking<K> => {
	const out = new Set<K>();
	let anchor: K | null = null;
	return {
		note: (key, on) => {
			anchor = key;
			if (on) out.delete(key); else out.add(key);
		},
		range: (keys, key) => {
			const from = anchor == null ? -1 : keys.indexOf(anchor);
			const to = keys.indexOf(key);
			if (from == -1 || to == -1 || from == to) return null;
			// The one clicked is wanted, whatever happened to it before.
			out.delete(key);
			anchor = key;
			return keys.slice(Math.min(from, to), Math.max(from, to) + 1).filter(item => !out.has(item));
		},
		forget: () => { out.clear(); anchor = null; },
	};
};

export { createPicking };
export type { Picking };
