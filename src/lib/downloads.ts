import type { Request } from "express";
import type { ResultSetHeader } from "mysql2";
import { connect, dbTransaction } from "./database/core.js";
import { logger } from "./logger.js";
import { dayKey } from "./frontend/account.js";
import { HEX64 } from "../interfaces/nostr.js";

/**
 * Downloads per file and day, for the uploader's statistics. Only the hash, the
 * day and a number: not who asked, nor from where. They add up in memory and go
 * to the database once a minute, so serving a file never waits for it.
 */

const FLUSH_MS = 60 * 1000;
const CHUNK = 500;
// Files waiting to be written; past this new ones are let go until the database is back.
const MAX_PENDING = 100000;
// Days are kept this long (the longest daily chart is 12 weeks), then added up by month.
const DAILY_DAYS = 92;
const KEEP_DAYS = 400;
const TIDY_MS = 24 * 60 * 60 * 1000;

// "day hash" => downloads
let pending = new Map<string, number>();

/**
 * Whether a request is a download: the file from its start. The rest of a video
 * being played, the two bytes a player asks for first, and what this site's own
 * pages show are not.
 */
const isDownload = (method: string, range?: string, fetchSite?: string): boolean => {
	if (method != "GET") return false;
	if (fetchSite == "same-origin" || fetchSite == "same-site") return false;
	const part = /^bytes=(\d*)-(\d*)$/.exec(String(range || "").trim());
	if (!part) return true;
	return part[1] != "" && Number(part[1]) == 0 && (part[2] == "" || Number(part[2]) > 1);
};

/** Counts a file being served. `hash` is the one of the served bytes. */
const countDownload = (req: Request, hash: string): void => {
	if (!HEX64.test(hash) || !isDownload(req.method, req.headers.range, req.headers["sec-fetch-site"]?.toString())) return;
	const key = `${dayKey(new Date())} ${hash}`;
	const count = pending.get(key);
	if (count === undefined && pending.size >= MAX_PENDING) return;
	pending.set(key, (count || 0) + 1);
};

/** Writes what is waiting. What can't be written waits for the next time. */
const flushDownloads = async (): Promise<void> => {
	if (pending.size == 0) return;
	const batch = [...pending];
	pending = new Map();
	for (let i = 0; i < batch.length; i += CHUNK) {
		const chunk = batch.slice(i, i + CHUNK);
		try {
			const pool = await connect("flushDownloads");
			await pool.query(
				`INSERT INTO mediadownloads (day, hash, downloads) VALUES ${chunk.map(() => "(?, UNHEX(?), ?)").join(", ")} ON DUPLICATE KEY UPDATE downloads = downloads + VALUES(downloads)`,
				chunk.flatMap(([key, count]) => [...key.split(" "), count]));
		} catch (error) {
			logger.error(`flushDownloads - ${chunk.length} files not saved, trying again later: ${error}`);
			for (const [key, count] of chunk) pending.set(key, (pending.get(key) || 0) + count);
		}
	}
};

/** Adds old days up into the first of their month and drops what no chart shows. */
const tidyDownloads = async (): Promise<void> => {
	const now = new Date();
	const back = (days: number): string => dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days));
	const old = "day < ? AND DAYOFMONTH(day) <> 1";
	await dbTransaction("tidyDownloads", async conn => {
		await conn.query("DELETE FROM mediadownloads WHERE day < ?", [back(KEEP_DAYS)]);
		await conn.query(
			`INSERT INTO mediadownloads (day, hash, downloads)
			 SELECT * FROM (SELECT DATE_FORMAT(day, '%Y-%m-01') AS month, hash, SUM(downloads) AS total FROM mediadownloads WHERE ${old} GROUP BY month, hash) AS months
			 ON DUPLICATE KEY UPDATE downloads = downloads + VALUES(downloads)`, [back(DAILY_DAYS)]);
		const [gone] = await conn.query<ResultSetHeader>(`DELETE FROM mediadownloads WHERE ${old}`, [back(DAILY_DAYS)]);
		if (gone.affectedRows > 0) logger.info(`tidyDownloads - ${gone.affectedRows} daily counts added up by month`);
	});
};

/** Starts the writes and the daily tidy up. Called once, when the server starts. */
const startDownloads = (): void => {
	let busy = false;
	setInterval(async () => {
		if (busy) return;
		busy = true;
		try { await flushDownloads(); } finally { busy = false; }
	}, FLUSH_MS).unref();
	setTimeout(tidyDownloads, 5 * FLUSH_MS).unref();
	setInterval(tidyDownloads, TIDY_MS).unref();
};

export { countDownload, flushDownloads, isDownload, startDownloads, tidyDownloads };
