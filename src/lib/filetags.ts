import type { ResultSetHeader } from "mysql2";
import { connect, dbDelete, dbMultiSelect } from "./database/core.js";
import { logger } from "./logger.js";

/**
 * Tags an account puts on its own files, to find them again. Private: they hang
 * from the uploader's row in mediafiles, so two accounts with the same file have
 * their own, and only the owner's account endpoints return them.
 */

const TAG_MAX = 40;
const TAGS_PER_FILE = 20;

/** A tag as it is kept: lower case, single spaces, no "#" in front. Empty when nothing is left. */
const cleanTag = (value: unknown): string => {
	if (typeof value != "string") return "";
	const tag = value.normalize("NFC").replace(/[\p{C},]/gu, " ").replace(/\s+/g, " ").trim().replace(/^[#\s]+/, "").toLowerCase();
	return [...tag].slice(0, TAG_MAX).join("").trim();
};

/** The valid tags of a list or a comma separated text, without repeats. */
const cleanTags = (value: unknown): string[] => {
	const list = Array.isArray(value) ? value : typeof value == "string" ? value.split(",") : [];
	return [...new Set(list.map(cleanTag).filter(tag => tag != ""))].slice(0, TAGS_PER_FILE);
};

/** Tags of some files, by file id. */
const tagsOfFiles = async (ids: number[]): Promise<Map<number, string[]>> => {
	const tags = new Map<number, string[]>();
	if (ids.length == 0) return tags;
	const rows = await dbMultiSelect(["fileid", "tag"], "mediatags", `fileid IN (${ids.map(() => "?").join(", ")}) ORDER BY tag`, ids, false);
	for (const row of rows) tags.set(Number(row.fileid), [...(tags.get(Number(row.fileid)) || []), String(row.tag)]);
	return tags;
};

/** Every tag an account uses, with how many files have it. */
const tagsOfAccount = async (pubkey: string): Promise<{ tag: string; files: number }[]> => {
	const rows = await dbMultiSelect(["MIN(t.tag) AS tag", "COUNT(*) AS files"], "mediatags t JOIN mediafiles m ON m.id = t.fileid",
		"m.pubkey = ? AND m.active = '1' AND m.original_hash IS NOT NULL GROUP BY t.tag ORDER BY t.tag", [pubkey], false);
	return rows.map(row => ({ tag: String(row.tag), files: Number(row.files) || 0 }));
};

interface TagResult { done: string[]; failed: { id: string; message: string }[] }

/**
 * Adds or removes tags on an account's own files.
 * @param refs hashes (the original one) or row ids, as the account page sends them
 */
const changeFileTags = async (pubkey: string, refs: string[], tags: string[], add: boolean): Promise<TagResult> => {
	const result: TagResult = { done: [], failed: [] };
	const fail = (id: string, message: string): void => { result.failed.push({ id, message }); };

	// By row id only for an all-digits id: MySQL reads a hash starting with digits as a number.
	const ids = refs.filter(ref => /^\d{1,12}$/.test(ref));
	const hashes = refs.filter(ref => !/^\d{1,12}$/.test(ref));
	const own = [
		...(ids.length ? [`id IN (${ids.map(() => "?").join(", ")})`] : []),
		...(hashes.length ? [`original_hash IN (${hashes.map(() => "?").join(", ")})`] : []),
	];
	if (own.length == 0 || tags.length == 0) return result;
	const rows = await dbMultiSelect(["id", "original_hash"], "mediafiles", `pubkey = ? AND active = '1' AND (${own.join(" OR ")})`, [pubkey, ...ids, ...hashes], false);
	const current = add ? await tagsOfFiles(rows.map(row => Number(row.id))) : new Map<number, string[]>();

	const pool = await connect("changeFileTags");
	for (const ref of refs) {
		const files = rows.filter(row => String(row.id) == ref || String(row.original_hash) == ref).map(row => Number(row.id));
		if (files.length == 0) { fail(ref, "File not found"); continue; }
		if (add && files.some(id => new Set([...(current.get(id) || []), ...tags]).size > TAGS_PER_FILE)) { fail(ref, `A file can have up to ${TAGS_PER_FILE} tags`); continue; }
		try {
			if (add) {
				const pairs = files.flatMap(id => tags.map(tag => [id, tag]));
				await pool.query<ResultSetHeader>(`INSERT IGNORE INTO mediatags (fileid, tag) VALUES ${pairs.map(() => "(?, ?)").join(", ")}`, pairs.flat());
			} else {
				await pool.query<ResultSetHeader>(`DELETE FROM mediatags WHERE fileid IN (${files.map(() => "?").join(", ")}) AND tag IN (${tags.map(() => "?").join(", ")})`, [...files, ...tags]);
			}
			result.done.push(ref);
		} catch (error) {
			logger.error(`changeFileTags - Tags not saved for ${ref}: ${error}`);
			fail(ref, "Tags not saved");
		}
	}
	return result;
};

/** A deleted file leaves no tags behind: a row id could be given out again. */
const dropFileTags = async (fileid: string | number): Promise<void> => {
	if ((await tagsOfFiles([Number(fileid)])).size > 0) await dbDelete("mediatags", ["fileid"], [fileid]);
};

export { cleanTag, cleanTags, tagsOfFiles, tagsOfAccount, changeFileTags, dropFileTags, TAGS_PER_FILE, TAG_MAX };
export type { TagResult };
