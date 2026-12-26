import { dbMultiSelect, dbUpdate } from "./database/core.js";

// Reports of files (BUD-09, kind 1984 with x tags). One is still to handle while a file it
// names is on this server, is not banned, and nobody dismissed the report. Banning the file is
// an answer too, wherever it is done from, and so is marking it NSFW when all that was said of
// it is that it shows nudity.

interface FileReports {
	count: number;
	types: string[];
	// What they say, the newest first, a few.
	texts: string[];
	// When the first one was signed, in seconds.
	since: number;
}

interface NamedFile { report: number; hash: string; type: string; text: string; at: number }
interface HostedFile { id: number; hash: string; original_hash: string; banned: boolean; nsfw: boolean }

interface OpenReports {
	files: Map<number, FileReports>;
	// Row ids of the reports, and the files each one still waits for.
	reports: Map<number, Set<number>>;
	// The reported hashes that are still to handle.
	hashes: Set<string>;
}

const TEXTS_MAX = 5;
const CACHE_MS = 10 * 1000;

/** Whether a report asks for nothing more than the NSFW mark. */
const isNudity = (type: string): boolean => type == "nudity";

const typeOf = (extra: unknown): string => {
	try {
		const parsed = JSON.parse(String(extra || "[]"));
		return String((Array.isArray(parsed) ? parsed[0] : parsed) || "other");
	} catch {
		return String(extra || "other");
	}
};

/**
 * Puts the reports nobody dismissed next to the files of the server.
 * @param named - A row for each file a report names, the newest report first.
 * @param hosted - The files with any of those hashes.
 */
const matchReports = (named: NamedFile[], hosted: HostedFile[]): OpenReports => {
	const open: OpenReports = { files: new Map(), reports: new Map(), hashes: new Set() };
	// The same file may have been uploaded many times: the last copy stands for all of them, and
	// a ban on any of them is one on the file.
	const byHash = new Map<string, HostedFile>();
	const banned = new Set<string>();
	const nsfw = new Set<string>();
	for (const file of hosted) {
		for (const hash of [file.hash, file.original_hash]) {
			if (!hash) continue;
			if (file.banned) banned.add(hash);
			if (file.nsfw) nsfw.add(hash);
			if (file.id > (byHash.get(hash)?.id ?? 0)) byHash.set(hash, file);
		}
	}
	for (const row of named) {
		const file = byHash.get(row.hash);
		if (file && !banned.has(row.hash) && !(isNudity(row.type) && nsfw.has(row.hash))) {
			open.hashes.add(row.hash);
			const waiting = open.reports.get(row.report) || new Set<number>();
			const again = waiting.has(file.id);
			open.reports.set(row.report, waiting.add(file.id));
			const kept = open.files.get(file.id) || { count: 0, types: [], texts: [], since: row.at };
			if (!again) kept.count++;
			if (!kept.types.includes(row.type)) kept.types.push(row.type);
			if (row.text != "" && kept.texts.length < TEXTS_MAX && !kept.texts.includes(row.text)) kept.texts.push(row.text);
			kept.since = Math.min(kept.since, row.at);
			open.files.set(file.id, kept);
		}
	}
	return open;
};

/**
 * The files of the server with any of some hashes, the one they were uploaded with or the one
 * they are served with. Two lookups: an OR over both columns would not use their indexes.
 */
const filesByHash = async (hashes: string[]): Promise<(HostedFile & { active: number, filename: string })[]> => {
	const wanted = [...new Set(hashes)].filter(hash => /^[a-f0-9]{64}$/.test(hash));
	const files = new Map<number, HostedFile & { active: number, filename: string }>();
	for (let i = 0; i < wanted.length; i += 500) {
		const part = wanted.slice(i, i + 500);
		for (const column of ["original_hash", "hash"]) {
			const found = await dbMultiSelect(
				["mediafiles.id", "mediafiles.hash", "mediafiles.original_hash", "mediafiles.active", "mediafiles.nsfw", "mediafiles.filename", "EXISTS (SELECT 1 FROM banned WHERE banned.originid = CAST(mediafiles.id AS CHAR) AND banned.origintable = 'mediafiles' AND banned.active = '1') AS banned"],
				"mediafiles", `mediafiles.${column} IN (${part.map(() => "?").join(", ")})`, part, false);
			for (const row of found) files.set(Number(row.id), { id: Number(row.id), hash: String(row.hash || ""), original_hash: String(row.original_hash || ""), banned: Number(row.banned) == 1, nsfw: Number(row.nsfw) == 1, active: Number(row.active), filename: String(row.filename || "") });
		}
	}
	return [...files.values()];
};

let cached: { at: number; data: OpenReports } | null = null;
const forgetReports = (): void => { cached = null; };

/**
 * The reports still to handle.
 * @param fresh - Read now: for the lists the admin acts on, where what was just handled has to go.
 */
const readOpenReports = async (fresh: boolean = false): Promise<OpenReports> => {
	if (!fresh && cached && Date.now() - cached.at < CACHE_MS) return cached.data;
	const rows = await dbMultiSelect(
		["events.id", "events.content", "events.created_at", "eventtags.tag_value", "eventtags.extra_values"],
		"events INNER JOIN eventtags ON eventtags.event_id = events.event_id AND eventtags.tag_name = 'x'",
		"events.kind = 1984 AND events.active = 1 AND events.checked = 0 ORDER BY events.created_at DESC", [], false);
	const named = rows.map(row => ({ report: Number(row.id), hash: String(row.tag_value || "").toLowerCase(), type: typeOf(row.extra_values), text: String(row.content || "").trim().slice(0, 300), at: Number(row.created_at) || 0 }));
	const hosted = await filesByHash(named.map(row => row.hash));
	const data = matchReports(named, hosted);
	cached = { at: Date.now(), data };
	return data;
};

/**
 * Dismisses the reports of some files. One that names another file still to handle stays open.
 * @param files - Ids of the files.
 * @returns How many reports were dismissed, and how many stay open for another file.
 */
const dismissFileReports = async (files: number[]): Promise<{ dismissed: number[]; left: number }> => {
	forgetReports();
	const open = await readOpenReports();
	const chosen = new Set(files);
	const dismissed: number[] = [];
	let left = 0;
	for (const [report, waiting] of open.reports) {
		if (![...waiting].some(id => chosen.has(id))) continue;
		if (![...waiting].every(id => chosen.has(id))) { left++; continue; }
		if (await dbUpdate("events", { "checked": 1 }, ["id"], [String(report)])) dismissed.push(report);
	}
	forgetReports();
	return { dismissed, left };
};

export { filesByHash, isNudity, matchReports, readOpenReports, dismissFileReports, forgetReports, typeOf };
export type { FileReports, OpenReports };
