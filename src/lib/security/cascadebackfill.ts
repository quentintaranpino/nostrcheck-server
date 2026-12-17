// Applies the ban cascade (lib/security/cascade.ts) to media bans that already
// existed when it shipped: every active CSAM or SERVICE_ABUSE ban on a file, in id
// order. Progress lives in jobstate, so a restart carries on where it stopped.
//
// Pause:  UPDATE jobstate SET paused = 1 WHERE name = 'ban_cascade_media';
// Re-run from the start (after a batch of manual bans, say):
//         UPDATE jobstate SET done = 0, state = NULL WHERE name = 'ban_cascade_media';
//         and restart the server.
//
// Bans made after the cascade shipped already cascade when they are made, so
// a finished run only needs repeating for bans that came in some other way.
import { connect } from "../database/core.js";
import { isModuleEnabled } from "../config/core.js";
import { logger } from "../logger.js";
import { cascadeMediaBan, CASCADE_CATEGORIES } from "./cascade.js";

const BAN_CASCADE_JOB = "ban_cascade_media";
const BATCH = 25;
const PAUSE_MS = 500;

interface BanCascadeState {
	lastId: number;
	bans: number;
	pubkeys: number;
	ips: number;
	quarantined: number;
	startedAt: number;
	finishedAt: number;
}

const emptyState = (): BanCascadeState => ({ lastId: 0, bans: 0, pubkeys: 0, ips: 0, quarantined: 0, startedAt: 0, finishedAt: 0 });

const parseState = (raw: string | null): BanCascadeState => {
	try {
		const parsed = raw ? JSON.parse(raw) : {};
		return { ...emptyState(), ...parsed };
	} catch {
		return emptyState();
	}
};

let running = false;

const runBanCascadeBackfill = async (): Promise<void> => {

	const pool = await connect("banCascadeBackfill");
	await pool.execute("INSERT IGNORE INTO jobstate (name, state) VALUES (?, ?)", [BAN_CASCADE_JOB, JSON.stringify(emptyState())]);

	const read = async () => {
		const [rows] = await pool.execute("SELECT paused, done, state FROM jobstate WHERE name = ?", [BAN_CASCADE_JOB]);
		const row = (rows as { paused: number, done: number, state: string | null }[])[0];
		return row ? { paused: Number(row.paused) == 1, done: Number(row.done) == 1, state: parseState(row.state) } : null;
	};
	const save = async (state: BanCascadeState, done: boolean) => {
		await pool.execute("UPDATE jobstate SET state = ?, done = ? WHERE name = ?", [JSON.stringify(state), done ? 1 : 0, BAN_CASCADE_JOB]);
	};

	const job = await read();
	if (!job || job.done) return;
	const state = job.state;
	if (state.startedAt == 0) state.startedAt = Math.floor(Date.now() / 1000);
	logger.info(`banCascadeBackfill - Starting from ban id ${state.lastId}`);

	// Same hash, same uploaders: a hash already cascaded in this run is skipped.
	const seenOrigins = new Set<number>();
	const placeholders = CASCADE_CATEGORIES.map(() => "?").join(", ");

	while (true) {
		const current = await read();
		if (!current || current.paused) {
			logger.info(`banCascadeBackfill - Paused by hand at ban id ${state.lastId}`);
			return;
		}

		// Fixed SQL text: only the values change, so this is a single prepared statement.
		const [rows] = await pool.execute(
			`SELECT id, originid, category, reason FROM banned WHERE origintable = 'mediafiles' AND active = 1 AND category IN (${placeholders}) AND id > ? ORDER BY id LIMIT ${BATCH}`,
			[...CASCADE_CATEGORIES, state.lastId]);
		const bans = rows as { id: number, originid: number, category: string, reason: string | null }[];
		if (bans.length == 0) break;

		for (const ban of bans) {
			state.lastId = Number(ban.id);
			if (seenOrigins.has(Number(ban.originid))) continue;
			seenOrigins.add(Number(ban.originid));
			try {
				const result = await cascadeMediaBan(Number(ban.originid), String(ban.category), String(ban.reason || ""), "system");
				if (!result) continue;
				state.bans++;
				state.pubkeys += result.pubkeys;
				state.ips += result.ips;
				state.quarantined += result.quarantined;
			} catch (error) {
				logger.error(`banCascadeBackfill - Ban ${ban.id} (media ${ban.originid}) failed: ${error}`);
			}
		}

		await save(state, false);
		await new Promise(resolve => setTimeout(resolve, PAUSE_MS));
	}

	state.finishedAt = Math.floor(Date.now() / 1000);
	await save(state, true);
	logger.info(`banCascadeBackfill - Done: ${state.bans} bans cascaded, ${state.pubkeys} pubkeys and ${state.ips} IPs banned, ${state.quarantined} files quarantined`);
};

/**
 * Starts the backfill in the background, once per process. Needs the security
 * module; a failure is logged and it waits for the next start.
 */
const startBanCascadeBackfill = (): void => {
	if (running || !isModuleEnabled("security", "")) return;
	running = true;
	runBanCascadeBackfill()
		.catch(error => logger.error(`startBanCascadeBackfill - Stopped: ${error}`))
		.finally(() => { running = false; });
};

export { startBanCascadeBackfill, BAN_CASCADE_JOB };
