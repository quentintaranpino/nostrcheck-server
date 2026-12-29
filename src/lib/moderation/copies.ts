import { dbMultiSelect, dbUpdateByIds } from "../database/core.js";
import { logger } from "../logger.js";
import { isEntityBanned } from "../security/banned.js";

/** How the audit log calls the files switched off with the ban of their uploader. */
const QUARANTINED = "quarantined by ban cascade";

const HASHES_AT_ONCE = 200;

interface Copy { id: number; pubkey: string; original_hash: string }

/**
 * A file hidden or shown by a moderator is the same file whoever uploaded it. Does the same with
 * the rows other people have of it. What somebody does with their own file (its visibility, or
 * deleting it) never comes here.
 *
 * @param ids - The rows just changed.
 * @param active - What they were set to.
 * @returns The other rows that were changed.
 */
const followCopies = async (ids: number[], active: boolean): Promise<Copy[]> => {

	if (ids.length == 0) return [];
	const changed: Copy[] = [];
	try {
		const own = await dbMultiSelect(["original_hash", "hash"], "mediafiles", `id IN (${ids.map(() => "?").join(", ")})`, ids, false);
		const hashes = [...new Set(own.flatMap(row => [String(row.original_hash || ""), String(row.hash || "")]))].filter(hash => /^[a-f0-9]{64}$/i.test(hash));

		const copies = new Map<number, Copy>();
		for (let i = 0; i < hashes.length; i += HASHES_AT_ONCE) {
			const some = hashes.slice(i, i + HASHES_AT_ONCE);
			// One length for them all: each one prepares its own statement in the database.
			if (some.length > 1) some.push(...Array(HASHES_AT_ONCE - some.length).fill(some[0]));
			const marks = some.map(() => "?").join(", ");
			// A failed upload has no file to show.
			const rows = await dbMultiSelect(["id", "pubkey", "original_hash"], "mediafiles",
				`(original_hash IN (${marks}) OR hash IN (${marks})) AND active = '${active ? 0 : 1}' AND status NOT IN ('error', 'failed', 'hidden', 'processing')`, [...some, ...some], false);
			for (const row of rows) if (!ids.includes(Number(row.id))) copies.set(Number(row.id), { id: Number(row.id), pubkey: String(row.pubkey || ""), original_hash: String(row.original_hash || "") });
		}

		// The files of a banned uploader come back when their ban is lifted.
		if (active) {
			for (const pubkey of new Set([...copies.values()].map(copy => copy.pubkey)))
				if (pubkey != "" && await isEntityBanned(pubkey, "registered")) for (const copy of [...copies.values()]) if (copy.pubkey == pubkey) copies.delete(copy.id);
		}

		if (copies.size > 0) for (const id of await dbUpdateByIds("mediafiles", { active: active ? 1 : 0 }, [...copies.keys()])) changed.push(copies.get(Number(id)) as Copy);
	} catch (error) {
		logger.error(`followCopies - Cannot ${active ? "show" : "hide"} the copies of ${ids.length} file(s): ${error}`);
	}
	return changed;
};

export { followCopies, QUARANTINED };
