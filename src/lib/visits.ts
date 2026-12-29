import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";
import { connect, dbMultiSelect } from "./database/core.js";
import { isOwnHost } from "./config/core.js";
import { logger } from "./logger.js";
import { dayKey } from "./frontend/account.js";
import { getClientInfo } from "./security/ips.js";

/**
 * Visits to the pages, counted here and not in the browser: no cookies, no
 * scripts, no third parties. The database gets numbers per day, and new
 * visitors per hour, and nothing about who. To count somebody once a day a scrambled code lives in memory; the
 * key that makes it is random, never written, and changes every day.
 *
 * Many robots say they are a browser and only take the page. So a page counts once
 * the same visitor also asks for the empty style sheet it carries (SEEN_PATH).
 */

const FLUSH_MS = 60 * 1000;
const TIDY_MS = 24 * 60 * 60 * 1000;
const KEEP_DAYS = 400;
const MAX_VISITORS = 200000;
// Anyone can write the address they say they come from: past this many in a day the rest go as one.
const MAX_SITES = 200;
const SEEN_PATH = "/static/seen";
const SEEN_MS = 60 * 1000;
const MAX_WAITING = 20000;
const OTHER_SITES = "other";

// "hour" is the visitors again, by the hour of the day they first came: "00" to "23".
type VisitKind = "visitors" | "page" | "from" | "hour";
type VisitRow = { day: string; kind: VisitKind; name: string; visits: number };

// First part of the address => how the dashboard calls it. Anything else is not counted.
const PAGES: Record<string, string> = {
	"": "Home", gallery: "Gallery", public: "Gallery", directory: "Directory", relay: "Relay", tools: "Tools",
	documentation: "Docs", register: "Register", login: "Sign in", account: "Account", u: "Profiles", profile: "Profiles",
	tos: "Terms", privacy: "Privacy", legal: "Legal",
};

const ROBOTS = /bot|crawl|spider|slurp|headless|lighthouse|preview|scan|monitor|checker/i;

let pending = new Map<string, number>();
let today = { day: "", key: Buffer.alloc(0), seen: new Set<string>(), sites: new Set<string>() };

/** The page an address opens, "" for what is not counted. Never says whose profile. */
const pageOf = (url: string): string => {
	const parts = url.split(/[?#]/)[0].replace(/^\/api\/v2(?=\/|$)/, "").split("/").filter(part => part != "");
	const first = (parts[0] || "").toLowerCase();
	// /api/v2/account/files and the like are answers for scripts, but those don't come as a visit.
	return Object.prototype.hasOwnProperty.call(PAGES, first) ? PAGES[first] : "";
};

/** Whether a request is somebody opening a page: what a browser says of itself, robots out. */
const isVisit = (method: string, headers: Record<string, string | string[] | undefined>): boolean => {
	if (method != "GET") return false;
	if (headers["sec-fetch-mode"] != "navigate" || headers["sec-fetch-dest"] != "document") return false;
	// Loaded ahead, in case it gets opened.
	if (/prefetch|prerender/.test(`${headers["sec-purpose"] || ""} ${headers["purpose"] || ""}`)) return false;
	return !ROBOTS.test(String(headers["user-agent"] || "bot"));
};

/** The site a visit comes from: its name alone, "" for the ones of this server, relay. and cdn. too, or when the browser doesn't say. */
const siteOf = (referer: string | undefined, fetchSite: string | undefined, host: string): string => {
	if (!referer || fetchSite == "same-origin" || fetchSite == "same-site") return "";
	try {
		const url = new URL(referer);
		if (url.protocol != "https:" && url.protocol != "http:") return "";
		const name = url.hostname.toLowerCase().replace(/^www\./, "");
		return name.length > 100 || name == host.toLowerCase().replace(/^www\./, "") || isOwnHost(name) ? "" : name;
	} catch {
		return "";
	}
};

const add = (day: string, kind: VisitKind, name: string): void => {
	const key = `${day}|${kind}|${name}`;
	pending.set(key, (pending.get(key) || 0) + 1);
};

/** Counts one visit. `who` never leaves this function but scrambled. */
const noteVisit = (page: string, site: string, who: string, now: Date = new Date()): void => {
	const day = dayKey(now);
	if (today.day != day) today = { day, key: crypto.randomBytes(32), seen: new Set(), sites: new Set() };

	add(day, "page", page);

	const code = crypto.createHmac("sha256", today.key).update(who).digest("base64").slice(0, 16);
	if (!today.seen.has(code) && today.seen.size < MAX_VISITORS) {
		today.seen.add(code);
		add(day, "visitors", "");
		add(day, "hour", String(now.getHours()).padStart(2, "0"));
	}

	if (site != "") {
		const known = today.sites.has(site) || today.sites.size < MAX_SITES;
		if (known) today.sites.add(site);
		add(day, "from", known ? site : OTHER_SITES);
	}
};

type Waiting = { page: string; site: string; at: number };
// Pages sent, waiting for their style sheet. Oldest visitors first.
const waiting = new Map<string, Waiting[]>();

/** Keeps a page sent until its style sheet is asked for. */
const waitForSeen = (page: string, site: string, who: string, now: number = Date.now()): void => {
	for (const [old, pages] of waiting) {
		if (waiting.size < MAX_WAITING && now - pages[pages.length - 1].at < SEEN_MS) break;
		waiting.delete(old);
	}
	const pages = (waiting.get(who) || []).filter(sent => now - sent.at < SEEN_MS).slice(-19);
	waiting.delete(who);
	waiting.set(who, [...pages, { page, site, at: now }]);
};

/** The oldest page this visitor has waiting, or null. One style sheet, one page. */
const takeSeen = (who: string, now: number = Date.now()): Waiting | null => {
	const pages = (waiting.get(who) || []).filter(sent => now - sent.at < SEEN_MS);
	const [first, ...rest] = pages;
	if (rest.length) waiting.set(who, rest); else waiting.delete(who);
	return first || null;
};

const whoIs = (req: Request): string => `${getClientInfo(req).ip} ${req.headers["user-agent"]}`;

/** Express middleware: counts the page once it has been sent and shown, admins aside. */
const countVisits = (req: Request, res: Response, next: NextFunction): void => {
	if (req.path == SEEN_PATH) {
		const sent = takeSeen(whoIs(req));
		if (sent) noteVisit(sent.page, sent.site, whoIs(req));
		res.set("Cache-Control", "no-store").type("text/css").send("");
		return;
	}
	const page = isVisit(req.method, req.headers) ? pageOf(req.originalUrl) : "";
	if (page != "") {
		res.on("finish", () => {
			try {
				if ((res.statusCode != 200 && res.statusCode != 304) || req.session?.allowed == true) return;
				waitForSeen(page, siteOf(req.headers.referer, req.headers["sec-fetch-site"]?.toString(), req.hostname || ""), whoIs(req));
			} catch (error) {
				logger.debug(`countVisits - ${error}`);
			}
		});
	}
	next();
};

/** Writes what is waiting. What can't be written waits for the next time. */
const flushVisits = async (): Promise<void> => {
	if (pending.size == 0) return;
	const batch = [...pending];
	pending = new Map();
	try {
		const pool = await connect("flushVisits");
		await pool.query(
			`INSERT INTO pagevisits (day, kind, name, visits) VALUES ${batch.map(() => "(?, ?, ?, ?)").join(", ")} ON DUPLICATE KEY UPDATE visits = visits + VALUES(visits)`,
			batch.flatMap(([key, count]) => [...key.split("|"), count]));
	} catch (error) {
		logger.error(`flushVisits - Visits not saved, trying again later: ${error}`);
		for (const [key, count] of batch) pending.set(key, (pending.get(key) || 0) + count);
	}
};

const tidyVisits = async (): Promise<void> => {
	try {
		const pool = await connect("tidyVisits");
		await pool.query("DELETE FROM pagevisits WHERE day < CURDATE() - INTERVAL ? DAY", [KEEP_DAYS]);
	} catch (error) {
		logger.warn(`tidyVisits - ${error}`);
	}
};

/** Starts the writes and the daily tidy up. Called once, when the server starts. */
const startVisits = (): void => {
	let busy = false;
	setInterval(async () => {
		if (busy) return;
		busy = true;
		try { await flushVisits(); } finally { busy = false; }
	}, FLUSH_MS).unref();
	setTimeout(tidyVisits, 5 * FLUSH_MS).unref();
	setInterval(tidyVisits, TIDY_MS).unref();
};

/** The counts from a day on, up to this moment. `day` is YYYY-MM-DD. */
const readVisits = async (day: string): Promise<VisitRow[]> => {
	await flushVisits();
	const rows = await dbMultiSelect(["DATE_FORMAT(day, '%Y-%m-%d') AS date", "kind", "name", "visits"], "pagevisits", "day >= ?", [day], false);
	return (rows || []).map(row => ({ day: String(row.date), kind: row.kind as VisitKind, name: String(row.name), visits: Number(row.visits) || 0 }));
};

/** The first day there are counts of, "" before the first one. */
const visitsSince = async (): Promise<string> => {
	const rows = await dbMultiSelect(["DATE_FORMAT(MIN(day), '%Y-%m-%d') AS date"], "pagevisits", "kind = ?", ["page"], true);
	return String(rows?.[0]?.date || "");
};

/**
 * Visitors from the start of a day to a moment of a later one (or of the same).
 * The hour under way counts by its minutes. Null when that last day has no hours kept.
 */
const visitorsUntil = (rows: VisitRow[], from: Date, until: Date): number | null => {
	const [first, last] = [dayKey(from), dayKey(until)];
	const sum = (list: VisitRow[]): number => list.reduce((total, row) => total + row.visits, 0);
	const before = sum(rows.filter(row => row.kind == "visitors" && row.day >= first && row.day < last));
	const hours = rows.filter(row => row.kind == "hour" && row.day == last);
	const all = sum(rows.filter(row => row.kind == "visitors" && row.day == last));
	// The day the hours began to be kept has some of them only.
	if (sum(hours) < all) return null;
	const now = until.getHours();
	const part = sum(hours.filter(row => Number(row.name) == now)) * until.getMinutes() / 60;
	return Math.round(before + sum(hours.filter(row => Number(row.name) < now)) + part);
};

/** Adds up a kind by name, the biggest first. */
const topVisits = (rows: VisitRow[], kind: VisitKind, size: number): { name: string; visits: number }[] => {
	const totals = new Map<string, number>();
	for (const row of rows) if (row.kind == kind) totals.set(row.name, (totals.get(row.name) || 0) + row.visits);
	return [...totals].map(([name, visits]) => ({ name, visits })).sort((a, b) => b.visits - a.visits || a.name.localeCompare(b.name)).slice(0, size);
};

export { countVisits, flushVisits, isVisit, noteVisit, pageOf, readVisits, siteOf, startVisits, takeSeen, topVisits, visitorsUntil, visitsSince, waitForSeen };
export type { VisitRow };
