import { dbMultiSelect, dbUpdate } from "../database/core.js";
import { logger } from "../logger.js";
import { getConfig } from "../config/core.js";
import { initRedis } from "../redis/client.js";
import { logAuditEvent } from "../audit/core.js";
import { isPublicIp, isCloudflareEdge } from "../security/cascade.js";
import { isTorExit } from "../security/tor.js";
import { purgeServedFiles } from "../servecache.js";

const redisCore = await initRedis(0, false);

// A classifier can call one file SAFE while the same uploader gets 20 others
// flagged that day. A non-SAFE verdict sends the uploader's recent SAFE files
// back to pending, and their new uploads wait for review for a day.
const CONTAGION_WINDOW_MS = 24 * 60 * 60 * 1000;
const SUSPECT_TTL = 24 * 60 * 60;
const CONTAGION_LIMIT = 500;
const HELD_REASON = "held: uploader has flagged files";

const HEX64 = /^[a-f0-9]{64}$/;

interface ContagionKeys {
	pubkey: string;
	ip: string;
}

interface ContagionWindow {
	from: string;
	to: string;
	markSuspect: boolean;
}

// Same format getNewDate writes to mediafiles.date, server local time.
const toLocalDatetime = (date: Date): string => {
	const pad = (value: number): string => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};

/**
 * Which sides of an uploader the rule can follow. The pubkey unless it is the
 * server's own; the IP only when nobody else shares it.
 *
 * @param pubkey - Uploader pubkey in hex.
 * @param rawIp - mediafiles.ip_address, possibly "client, proxy".
 * @param serverPubkey - The server's own pubkey, never followed.
 * @param isSharedIp - True for addresses that carry other people's traffic.
 * @returns The pubkey and IP to follow, "" for a side that doesn't apply.
 */
const getContagionKeys = (pubkey: string, rawIp: string, serverPubkey: string, isSharedIp: (ip: string) => boolean): ContagionKeys => {
	const hex = String(pubkey || "").toLowerCase();
	const server = String(serverPubkey || "").toLowerCase();
	// Older rows stored the forwarding chain; only the first entry is the client.
	const ip = String(rawIp || "").split(",")[0].trim();
	return {
		pubkey: HEX64.test(hex) && hex != server ? hex : "",
		ip: ip != "" && !isSharedIp(ip) ? ip : "",
	};
};

/**
 * Upload window around a flagged file, and whether its uploader is still worth
 * marking. A file re-classified long after upload still cleans its own day, but
 * doesn't mark anyone suspect today.
 *
 * @param uploaded - Upload date of the flagged file.
 * @param now - Current time.
 * @returns from/to in mediafiles.date format and the suspect flag.
 */
const getContagionWindow = (uploaded: Date, now: Date): ContagionWindow => {
	const anchor = isNaN(uploaded.getTime()) ? now : uploaded;
	const end = Math.min(anchor.getTime() + CONTAGION_WINDOW_MS, now.getTime());
	return {
		from: toLocalDatetime(new Date(anchor.getTime() - CONTAGION_WINDOW_MS)),
		to: toLocalDatetime(new Date(Math.max(end, anchor.getTime()))),
		markSuspect: now.getTime() - anchor.getTime() < CONTAGION_WINDOW_MS,
	};
};

/**
 * Whether a verdict spreads. Anything but SAFE does: UNSAFE, QUESTIONABLE and
 * an engine that couldn't answer.
 *
 * @param code - Moderation category code ("0" is SAFE).
 */
// "99" is the engine failing or timing out, not a verdict on the file.
const isFlaggingVerdict = (code: string): boolean => String(code) != "0" && String(code) != "99";

/**
 * Splits the candidate files by their audit trail. A file qualifies when the
 * classifier approved it and no admin ever acted on it.
 *
 * @param ids - Candidate media ids.
 * @param trail - auditlog rows of those ids: originid, source, eventtype.
 * @returns eligible ids, and the ids skipped because an admin touched them.
 */
const pickContagionFiles = (ids: string[], trail: { originid: string | number, source: string, eventtype: string }[]): { eligible: string[], reviewed: string[] } => {
	const classified = new Set<string>();
	const admin = new Set<string>();
	for (const row of trail) {
		if (row.source == "admin") admin.add(String(row.originid));
		else if (row.eventtype == "classified") classified.add(String(row.originid));
	}
	return {
		eligible: ids.filter(id => classified.has(id) && !admin.has(id)),
		reviewed: ids.filter(id => admin.has(id)),
	};
};

// Shared addresses: private ranges, Cloudflare edges, Tor exits.
const isSharedIp = (ip: string): boolean => !isPublicIp(ip) || isCloudflareEdge(ip) || isTorExit(ip);

const resolveKeys = (pubkey: string, rawIp: string): ContagionKeys =>
	getContagionKeys(pubkey, rawIp, String(getConfig(null, ["server", "pubkey"]) || ""), isSharedIp);

/**
 * Whether a new SAFE verdict has to wait for review because its uploader had
 * files flagged in the last 24 h.
 *
 * @param pubkey - Uploader pubkey.
 * @param rawIp - mediafiles.ip_address of the file.
 * @returns "pubkey" or "ip" for the side that is suspect, "" when none is.
 */
const getSuspectHold = async (pubkey: string, rawIp: string): Promise<string> => {
	try {
		const keys = resolveKeys(pubkey, rawIp);
		if (keys.pubkey != "" && await redisCore.get(`moderation:suspect:pubkey:${keys.pubkey}`)) return "pubkey";
		if (keys.ip != "" && await redisCore.get(`moderation:suspect:ip:${keys.ip}`)) return "ip";
	} catch (error) {
		logger.error(`getSuspectHold - Could not read suspect keys: ${error}`);
	}
	return "";
};

/**
 * Runs the contagion rule for a file that just got a non-SAFE verdict: marks
 * its uploader suspect for 24 h, and sends every other file of the same pubkey
 * or IP, uploaded within 24 h of it, that the classifier approved and no admin
 * has touched, back to checked = 0. That is the state an UNSAFE file is left
 * in: out of the public listings, pending review. Never throws.
 *
 * @param file - The flagged file: id, pubkey, ip_address, date.
 * @param verdict - The verdict description, for the audit rows.
 * @param tenant - Tenant of the moderation task.
 * @returns The number of files sent back to pending.
 */
const spreadContagion = async (file: { id: number | string, pubkey: string, ip_address: string, date: any }, verdict: string, tenant: string): Promise<number> => {

	const keys = resolveKeys(file.pubkey, file.ip_address);
	if (keys.pubkey == "" && keys.ip == "") return 0;
	const span = getContagionWindow(new Date(file.date), new Date());

	// Refreshed on every flagged file, so a busy uploader stays suspect.
	if (span.markSuspect) {
		try {
			if (keys.pubkey != "") await redisCore.set(`moderation:suspect:pubkey:${keys.pubkey}`, String(file.id), { EX: SUSPECT_TTL });
			if (keys.ip != "") await redisCore.set(`moderation:suspect:ip:${keys.ip}`, String(file.id), { EX: SUSPECT_TTL });
		} catch (error) {
			logger.error(`spreadContagion - Could not mark uploader of media ${file.id} as suspect: ${error}`);
		}
	}

	// Classifier approvals in the window. idx_date bounds the scan to a day of uploads.
	let candidates: any[] = [];
	try {
		const sides: string[] = [];
		const values: (string | number)[] = [span.from, span.to, Number(file.id)];
		if (keys.pubkey != "") { sides.push("pubkey = ?"); values.push(keys.pubkey); }
		if (keys.ip != "") { sides.push("TRIM(SUBSTRING_INDEX(ip_address, ',', 1)) = ?"); values.push(keys.ip); }
		candidates = await dbMultiSelect(["id", "filename", "pubkey", "original_hash", "ip_address"], "mediafiles",
			`date >= ? AND date <= ? AND id <> ? AND checked = '1' AND (${sides.join(" OR ")})`, values, false, `LIMIT ${CONTAGION_LIMIT}`);
	} catch (error) {
		logger.error(`spreadContagion - Could not read the files around media ${file.id}: ${error}`);
		return 0;
	}
	if (candidates.length == 0) return 0;

	// Only files the classifier approved (a "classified" row) and no admin has
	// touched. A failed read comes back empty, and then nothing qualifies.
	let trail: any[] = [];
	try {
		const ids = candidates.map(row => String(row.id));
		trail = await dbMultiSelect(["originid", "source", "eventtype"], "auditlog",
			`origintable = 'mediafiles' AND originid IN (${ids.map(() => "?").join(",")}) AND (source = 'admin' OR eventtype = 'classified')`, ids, false);
	} catch (error) {
		logger.error(`spreadContagion - Could not read the review trail around media ${file.id}: ${error}`);
		return 0;
	}
	const { eligible, reviewed } = pickContagionFiles(candidates.map(row => String(row.id)), trail);

	const changed: any[] = [];
	for (const row of candidates) {
		if (!eligible.includes(String(row.id))) continue;
		const updated = await dbUpdate("mediafiles", { checked: "0" }, ["id", "checked"], [row.id, "1"]);
		if (!updated) {
			logger.warn(`spreadContagion - Media ${row.id} not sent back to pending, it changed meanwhile or the update failed`);
			continue;
		}
		changed.push(row);
	}
	if (changed.length == 0) return 0;

	const reason = `${HELD_REASON} (media ${file.id}, ${verdict})`;
	for (const row of changed) {
		const byPubkey = keys.pubkey != "" && String(row.pubkey || "").toLowerCase() == keys.pubkey;
		await logAuditEvent({
			eventtype: "checked_unset",
			origintable: "mediafiles",
			originid: row.id,
			actor: "classifier",
			source: "classifier",
			tenant: tenant,
			pubkey: String(row.pubkey || ""),
			filehash: String(row.original_hash || ""),
			previous_value: "1",
			new_value: "0",
			action: "sent back to pending by contagion",
			reason: reason,
			details: { contagionFrom: Number(file.id), verdict, by: byPubkey ? "pubkey" : "ip" },
		});
	}

	// The serve cache purge scans Redis, so it doesn't hold the queue. A held file
	// stops being served when it loses checked; the rest only miss the CDN once.
	void purgeServedFiles(changed.map(row => ({ filename: String(row.filename || ""), original_hash: row.original_hash, pubkey: row.pubkey })));

	logger.info(`spreadContagion - media ${file.id} (${verdict}) | ${changed.length} file(s) back to pending | skipped (reviewed): ${reviewed.length}`);
	return changed.length;
};

export { getContagionKeys, getContagionWindow, pickContagionFiles, isFlaggingVerdict, getSuspectHold, spreadContagion, toLocalDatetime, HELD_REASON };
