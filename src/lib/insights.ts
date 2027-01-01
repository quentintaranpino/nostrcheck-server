import fs from "fs";
import { logger, getLastDayLogs } from "./logger.js";
import { getBackupTrouble } from "./backup/core.js";
import { getConfig, isModuleEnabled } from "./config/core.js";
import { dbMultiSelect, dbSelect, dbUpsert } from "./database/core.js";
import { getLocalEngineHealth } from "./moderation/local.js";
import { readOpenReports } from "./reports.js";
import { lastKnown } from "./lastknown.js";
import { getImportState } from "./relay/store/autoimport.js";
import { isServingFromStore, isStoreOnly } from "./relay/store/shadow.js";
import { readLastReceived } from "./relay/webevents.js";
import { countDoubts } from "./doubts.js";
import { countStopped } from "./security/keptlimits.js";

// What the dashboard overview shows beyond the counters: the figures an
// operator otherwise goes looking for by hand. One reading serves every
// admin for a minute, so polling the overview costs a handful of queries.

const DAY_MS = 24 * 60 * 60 * 1000;
const GB = 1024 * 1024 * 1024;
const CACHE_MS = 60 * 1000;
// More uploads than this many times a normal day is a burst worth a look.
const BURST = 3;
// One key with more than this share of the day's uploads stands out.
const TOP_SHARE = 0.25;
// A relay with this many events a day that gets none for these minutes has a problem.
const BUSY_RELAY = 1000;
const QUIET_MIN = 30;

// More connections than these stopped by the registration limits in a day: people, and not a robot.
const STOPPED = 5;

// A figure as the overview draws it: the value, a line under it, and whether it needs attention.
interface Insight {
	value: number | string | null;
	sub?: string;
	state?: "bad";
	href?: string;
}

type Insights = Record<string, Insight>;

let cached: { at: number; data: Insights } | null = null;

const banned = "EXISTS (SELECT 1 FROM banned WHERE banned.originid = CAST(mediafiles.id AS CHAR) AND banned.origintable = 'mediafiles' AND banned.active = '1')";

const round = (n: number, digits = 1): number => Math.round(n * 10 ** digits) / 10 ** digits;
const plural = (n: number, one: string, many: string): string => `${n.toLocaleString("en")} ${n == 1 ? one : many}`;

const agoWords = (ms: number): string => {
	const minutes = Math.floor(ms / 60000);
	return minutes < 60 ? plural(minutes, "minute", "minutes") : plural(Math.floor(minutes / 60), "hour", "hours");
};

// Boots of the server, newest last, kept in jobstate so a restart can be counted.
const BOOTS_KEY = "server-boots";
let boots: number[] = [];
const recordBoot = async (): Promise<void> => {
	try {
		const stored = await dbSelect("SELECT state FROM jobstate WHERE name = ?", "state", [BOOTS_KEY]);
		const previous = stored ? JSON.parse(String(stored)) : [];
		boots = [...(Array.isArray(previous) ? previous.filter((at: unknown) => Number.isFinite(at)) : []), Date.now()].slice(-50);
		await dbUpsert("jobstate", { name: BOOTS_KEY, state: JSON.stringify(boots), done: 0, paused: 0 }, ["name"]);
	} catch (error) {
		logger.warn(`recordBoot - Could not record the boot: ${error}`);
	}
};

const diskInsights = async (): Promise<Insights> => {
	if (getConfig(null, ["storage", "type"]) != "local") return {};
	const out: Insights = {};
	try {
		const stats = await fs.promises.statfs(getConfig(null, ["storage", "local", "mediaPath"]) || ".");
		const total = stats.blocks * stats.bsize;
		const free = stats.bavail * stats.bsize;
		const used = total > 0 ? (total - free) / total * 100 : 0;
		out.diskUsed = { value: round(used), sub: `${round(free / GB)} GB free of ${round(total / GB, 0)} GB`, state: used >= 90 ? "bad" : undefined };

		const week = Number(await dbSelect("SELECT COALESCE(SUM(filesize), 0) AS bytes FROM mediafiles WHERE date >= NOW() - INTERVAL 7 DAY", "bytes", [])) || 0;
		const perDay = week / 7;
		out.diskGrowth = { value: round(perDay / GB, 2), sub: "a day, average of the last 7" };
		const days = perDay > 0 ? Math.floor(free / perDay) : null;
		out.diskDaysLeft = days == null ? { value: "—", sub: "nothing uploaded this week" } : { value: days > 5 * 365 ? "5+ years" : plural(days, "day", "days"), sub: "at this week's pace", state: days < 30 ? "bad" : undefined };
	} catch (error) {
		logger.warn(`diskInsights - Could not read the disk: ${error}`);
	}
	return out;
};

const uploadInsights = async (): Promise<Insights> => {
	const out: Insights = {};
	const today = Number(await dbSelect("SELECT COUNT(*) AS n FROM mediafiles WHERE date >= NOW() - INTERVAL 1 DAY", "n", [])) || 0;
	const before = Number(await dbSelect("SELECT COUNT(*) AS n FROM mediafiles WHERE date >= NOW() - INTERVAL 8 DAY AND date < NOW() - INTERVAL 1 DAY", "n", [])) || 0;
	const typical = Math.round(before / 7);
	out.uploads24h = { value: today, sub: `${typical.toLocaleString("en")} on a normal day`, state: typical > 0 && today > typical * BURST ? "bad" : undefined };

	const top = await dbMultiSelect(["pubkey", "COUNT(*) AS n"], "mediafiles", "date >= NOW() - INTERVAL 1 DAY GROUP BY pubkey ORDER BY n DESC", [], true, "LIMIT 1");
	if (top.length > 0 && Number(top[0].n) > 0) {
		const pubkey = String(top[0].pubkey);
		const name = String(await dbSelect("SELECT username FROM registered WHERE hex = ? ORDER BY id ASC LIMIT 1", "username", [pubkey]) || "");
		const files = Number(top[0].n);
		out.topUploader = {
			value: files,
			sub: name != "" ? name : `${pubkey.slice(0, 12)}…, no address`,
			state: today >= 50 && files > today * TOP_SHARE ? "bad" : undefined,
			href: `/dashboard/moderation?pubkey=${pubkey}`,
		};
	} else {
		out.topUploader = { value: 0, sub: "nobody uploaded today" };
	}
	return out;
};

const registerInsights = async (): Promise<Insights> => {
	if (!isModuleEnabled("register", "")) return {};
	const stopped = await countStopped();
	return { registerStopped: {
		value: stopped,
		sub: stopped == 0 ? "nobody reached the limit" : `${plural(stopped, "connection", "connections")} over the limit`,
		state: stopped >= STOPPED ? "bad" : undefined,
		href: "/settings/security",
	} };
};

const doubtInsights = async (): Promise<Insights> => {
	if (!isModuleEnabled("nostraddress", "") || getConfig(null, ["security", "doubts", "enabled"]) == false) return {};
	const { families, alone } = await countDoubts();
	return { doubts: {
		value: families + alone,
		sub: families == 0 ? "" : `${plural(families, "group", "groups")} made by the same hand`,
		href: "/dashboard/doubts",
	} };
};

const reviewInsights = async (): Promise<Insights> => {
	const out: Insights = {};
	const pending = await dbMultiSelect(["COUNT(*) AS n", "SUM(date >= NOW() - INTERVAL 1 DAY) AS today", "MIN(date) AS oldest"], "mediafiles", `active = '1' AND checked <> 1 AND NOT ${banned}`, [], true);
	const n = Number(pending[0]?.n) || 0;
	out.reviewPending = { value: n, sub: `${plural(Number(pending[0]?.today) || 0, "came", "came")} in the last 24 h`, href: "/dashboard/moderation" };

	const oldest = pending[0]?.oldest ? new Date(pending[0].oldest).getTime() : NaN;
	out.reviewOldest = Number.isFinite(oldest) ? { value: Math.floor((Date.now() - oldest) / DAY_MS), sub: "since it was uploaded" } : { value: 0, sub: "nothing waiting" };

	// auditlog dates are UTC.
	const reviewed = Number(await dbSelect(
		"SELECT COUNT(DISTINCT originid) AS n FROM auditlog WHERE source = 'admin' AND createddate >= UTC_TIMESTAMP() - INTERVAL 1 DAY AND origintable = 'mediafiles' AND eventtype IN ('checked_set', 'nsfw_set', 'banned')",
		"n", [])) || 0;
	out.reviewed24h = { value: reviewed };
	return out;
};

const reportInsights = async (): Promise<Insights> => {
	const { files } = await readOpenReports();
	const since = Math.min(...[...files.values()].map(file => file.since));
	const serious = [...files.values()].filter(file => file.types.some(type => type == "csam" || type == "illegal")).length;
	return {
		reportsOpen: files.size == 0 ? { value: 0, sub: "every report is handled" } : {
			value: files.size,
			sub: `${serious > 0 ? `${serious.toLocaleString("en")} as illegal, ` : ""}the oldest from ${plural(Math.max(0, Math.floor((Date.now() / 1000 - since) / 86400)), "day", "days")} ago`,
			state: serious > 0 ? "bad" : undefined,
			href: "/dashboard/moderation?reported=1",
		},
	};
};

const inspectorInsights = (): Insights => {
	if (getConfig(null, ["media", "mediainspector", "enabled"]) != true || getConfig(null, ["media", "mediainspector", "type"]) == "remote") return {};
	const health = getLocalEngineHealth();
	const total = health.ok + health.failed;
	const share = total > 0 ? health.failed / total : 0;
	return {
		aiState: { value: health.running ? "Running" : "Stopped", sub: health.running ? "local model server" : "starts with the next file" },
		aiFailed: { value: health.failed, sub: `of ${plural(total, "file", "files")} in the last 24 h`, state: health.failed >= 5 && share >= 0.1 ? "bad" : undefined },
	};
};

// Only what is wrong: how the copies go is in their own page.
const backupInsights = (): Insights => {
	const trouble = getBackupTrouble();
	if (trouble == null) return {};
	const last = trouble.days < 0 ? "there is no good one" : trouble.days == 0 ? "the last good one is from less than a day ago" : `the last good one is from ${plural(trouble.days, "day", "days")} ago`;
	return { backup: { value: trouble.error != "" ? "failed" : trouble.days, sub: trouble.error != "" ? `${trouble.error}; ${last}` : "the automatic ones are off or not being made", state: "bad", href: "/dashboard/backups" } };
};

const serverInsights = (): Insights => {
	const since = Date.now() - DAY_MS;
	const logs = getLastDayLogs();
	const uptime = process.uptime() * 1000;
	const window = uptime < DAY_MS ? "since the start" : "in the last 24 h";
	const restarts = boots.filter(at => at >= since).length;
	return {
		errors24h: { value: logs.errors, sub: `${logs.errors > 0 ? `written ${plural(logs.errorTimes, "time", "times")}, ` : ""}${plural(logs.warnings, "warning", "warnings")} ${window}`, state: logs.errors > 0 ? "bad" : undefined, href: "/dashboard/logs" },
		restarts24h: { value: restarts, sub: uptime < 60000 ? "the last just now" : `the last ${agoWords(uptime)} ago`, state: restarts >= 3 ? "bad" : undefined },
	};
};

// A relay that gets events all day and suddenly none: nothing fails, so nobody notices.
const relayInsights = async (): Promise<Insights> => {
	if (!isModuleEnabled("relay", "")) return {};
	const now = Math.floor(Date.now() / 1000);
	const { last, recent: day } = await readLastReceived(now - 86400);
	if (last == 0) return {};
	const minutes = Math.max(0, Math.floor((now - last) / 60));
	return { lastEvent: { value: minutes, sub: `${plural(day, "event", "events")} in the last 24 h`, state: day >= BUSY_RELAY && minutes >= QUIET_MIN ? "bad" : undefined, href: "/dashboard/relay" } };
};

// Where the relay reads its events, and how bringing the older ones into LMDB goes.
const storeInsights = (): Insights => {
	if (!isModuleEnabled("relay", "")) return {};
	if (isServingFromStore()) return { relayStore: { value: "LMDB", sub: isStoreOnly() ? "on its own" : "with a copy in the database" } };
	const { phase, percent, needed, free } = getImportState();
	const gb = (mb: number): string => `${round(mb / 1024).toLocaleString("en")} GB`;
	const database = "Database";
	if (phase == "running") return { relayStore: { value: `${percent} %`, sub: "moved to LMDB, the database meanwhile" } };
	if (phase == "waiting") return { relayStore: { value: database, sub: "moves to LMDB when the relay has loaded" } };
	if (phase == "space") return { relayStore: { value: database, sub: `LMDB needs ${gb(needed)} free, there are ${gb(free)}`, state: "bad" } };
	if (phase == "failed") return { relayStore: { value: database, sub: "the move to LMDB failed, it will try again", state: "bad", href: "/dashboard/logs" } };
	return { relayStore: { value: database } };
};

const readInsights = async (): Promise<Insights> => {
	const parts = await Promise.all([diskInsights(), uploadInsights(), reviewInsights(), reportInsights(), relayInsights(), registerInsights(), doubtInsights()]);
	return Object.assign({}, ...parts, inspectorInsights(), backupInsights(), serverInsights());
};

/**
 * The overview's extra figures, read at most once a minute whoever asks.
 */
const getInsights = async (): Promise<Insights> => {
	// The move to LMDB is in memory and somebody may be watching it: always the last one.
	if (cached && Date.now() - cached.at < CACHE_MS) return { ...cached.data, ...storeInsights() };
	const data = await lastKnown("insights", async () => {
		const now = await readInsights();
		cached = { at: Date.now(), data: now };
		return now;
	});
	return { ...data, ...storeInsights() };
};

export { getInsights, recordBoot, Insight, Insights };
