import { cleanTag } from "./filetags.js";

/**
 * What an account can search and filter its files by, turned into the WHERE of
 * mediafiles. Values always go as parameters; the SQL text comes from here.
 *
 *   q      words, all of them: in a tag, the format, or the start of the hash
 *   type   image, video, audio, other or a format (png, mp4); any of them
 *   tag    tags; all of them
 *   from / to    days (YYYY-MM-DD), both included
 *   min / max    bytes
 *   shape  landscape, portrait, square; any of them
 *   is     hidden, public, review, sensitive, untagged; all of them
 */

const KINDS: Record<string, string> = {
	image: "mimetype LIKE 'image/%'",
	video: "mimetype LIKE 'video/%'",
	audio: "mimetype LIKE 'audio/%'",
	other: "(mimetype NOT LIKE 'image/%' AND mimetype NOT LIKE 'video/%' AND mimetype NOT LIKE 'audio/%')",
};
const WIDTH = "CAST(SUBSTRING_INDEX(dimensions, 'x', 1) AS UNSIGNED)";
const HEIGHT = "CAST(SUBSTRING_INDEX(dimensions, 'x', -1) AS UNSIGNED)";
const MEASURED = "dimensions REGEXP '^[1-9][0-9]*x[1-9][0-9]*$'";
const SHAPES: Record<string, string> = {
	landscape: `(${MEASURED} AND ${WIDTH} > ${HEIGHT})`,
	portrait: `(${MEASURED} AND ${WIDTH} < ${HEIGHT})`,
	square: `(${MEASURED} AND ${WIDTH} = ${HEIGHT})`,
};
const STATES: Record<string, string> = {
	hidden: "visibility <> 1",
	public: "visibility = 1",
	review: "(held = 1 OR checked <> 1)",
	sensitive: "nsfw = 1",
	untagged: "NOT EXISTS (SELECT 1 FROM mediatags t WHERE t.fileid = mediafiles.id)",
};
const SORTS: Record<string, string> = {
	date: "date DESC, id DESC",
	oldest: "date ASC, id ASC",
	size: "filesize DESC, id DESC",
	smallest: "filesize ASC, id ASC",
};
// Formats people write one way and MIME types another.
const FORMATS: Record<string, string> = { jpg: "jpeg", mov: "quicktime", mp3: "mpeg", svg: "svg+xml", mkv: "x-matroska" };
const MAX_VALUES = 20;
const MAX_WORDS = 8;

const text = (value: unknown): string => typeof value == "string" ? value : "";
const list = (value: unknown): string[] => [...new Set(text(value).toLowerCase().split(",").map(v => v.trim()).filter(v => v != ""))].slice(0, MAX_VALUES);
const known = (value: unknown, options: Record<string, string>): string[] => list(value).filter(v => Object.hasOwn(options, v));
const formatOf = (word: string): string => Object.hasOwn(FORMATS, word) ? FORMATS[word] : word;
const day = (value: unknown): string => {
	const v = text(value);
	return /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v) ? v : "";
};
const bytes = (value: unknown): number | null => /^\d{1,15}$/.test(text(value)) ? Number(value) : null;
const like = (value: string): string => value.replace(/[\\%_]/g, "\\$&");

interface FileSearch { where: string; params: (string | number)[]; order: string; sort: string }

/** The search of a request's query, for one key's active files. */
const fileSearch = (pubkey: string, query: Record<string, unknown>): FileSearch => {
	const where = ["pubkey = ?", "active = '1'", "original_hash IS NOT NULL"];
	const params: (string | number)[] = [pubkey];
	const add = (sql: string, ...values: (string | number)[]): void => { where.push(sql); params.push(...values); };

	for (const word of text(query.q).slice(0, 200).normalize("NFC").toLowerCase().split(/[\s,#]+/).filter(w => w != "").slice(0, MAX_WORDS)) {
		add("(EXISTS (SELECT 1 FROM mediatags t WHERE t.fileid = mediafiles.id AND t.tag LIKE ?) OR mimetype LIKE ? OR original_hash LIKE ? OR hash LIKE ?)",
			`%${like(word)}%`, `%${like(formatOf(word))}%`, `${like(word)}%`, `${like(word)}%`);
	}

	const types = list(query.type).filter(t => /^[a-z0-9.+-]{1,40}$/.test(t));
	const formats = types.filter(t => !Object.hasOwn(KINDS, t));
	const kinds = types.filter(t => Object.hasOwn(KINDS, t));
	if (types.length) add(`(${[...kinds.map(t => KINDS[t]), ...formats.map(() => "mimetype LIKE ?")].join(" OR ")})`, ...formats.map(t => `%/${like(formatOf(t))}`));

	for (const tag of list(query.tag).map(cleanTag).filter(t => t != "")) add("EXISTS (SELECT 1 FROM mediatags t WHERE t.fileid = mediafiles.id AND t.tag = ?)", tag);

	const from = day(query.from);
	const to = day(query.to);
	if (from) add("date >= ?", from);
	if (to) add("date < DATE_ADD(?, INTERVAL 1 DAY)", to);

	const min = bytes(query.min);
	const max = bytes(query.max);
	if (min !== null) add("filesize >= ?", min);
	if (max !== null) add("filesize <= ?", max);

	const shapes = known(query.shape, SHAPES);
	if (shapes.length) add(`(${shapes.map(s => SHAPES[s]).join(" OR ")})`);
	for (const state of known(query.is, STATES)) add(STATES[state]);

	const sort = Object.hasOwn(SORTS, text(query.sort)) ? text(query.sort) : "date";
	return { where: where.join(" AND "), params, order: SORTS[sort], sort };
};

export { fileSearch, KINDS };
export type { FileSearch };
