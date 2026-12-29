import { dbMultiSelect, dbUpdate } from "../database/core.js";
import { logger } from "../logger.js";
import { getConfig } from "../config/core.js";
import { initRedis } from "../redis/client.js";
import { logAuditEvent } from "../audit/core.js";
import { isPublicIp, isCloudflareEdge } from "../security/cascade.js";
import { isTorExit } from "../security/tor.js";
import { purgeServedFiles } from "../servecache.js";
import { HEX64 } from "../../interfaces/nostr.js";

const redisCore = await initRedis(0, false);

// A classifier can call one file SAFE while the same uploader gets 20 others
// flagged that day. A non-SAFE verdict sends the uploader's recent SAFE files
// back to pending, and their new uploads wait for review for a day.
const CONTAGION_WINDOW_MS = 24 * 60 * 60 * 1000;
const SUSPECT_TTL = 24 * 60 * 60;
const CONTAGION_LIMIT = 500;
const HELD_REASON = "held: uploader has flagged files";
const RELEASED_REASON = "released: flagged files approved";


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
 * @returns by: "pubkey" or "ip" for the side that is suspect, "" when none is.
 * from: the last flagged file of that uploader.
 */
const getSuspectHold = async (pubkey: string, rawIp: string): Promise<{ by: string, from: number }> => {
	try {
		const keys = resolveKeys(pubkey, rawIp);
		const byPubkey = keys.pubkey != "" ? await redisCore.get(`moderation:suspect:pubkey:${keys.pubkey}`) : null;
		if (byPubkey) return { by: "pubkey", from: Number(byPubkey) || 0 };
		const byIp = keys.ip != "" ? await redisCore.get(`moderation:suspect:ip:${keys.ip}`) : null;
		if (byIp) return { by: "ip", from: Number(byIp) || 0 };
	} catch (error) {
		logger.error(`getSuspectHold - Could not read suspect keys: ${error}`);
	}
	return { by: "", from: 0 };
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
 * @returns The ids of the files sent back to pending.
 */
const spreadContagion = async (file: { id: number | string, pubkey: string, ip_address: string, date: any }, verdict: string, tenant: string): Promise<number[]> => {

	const keys = resolveKeys(file.pubkey, file.ip_address);
	if (keys.pubkey == "" && keys.ip == "") return [];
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
		return [];
	}
	if (candidates.length == 0) return [];

	// Only files the classifier approved (a "classified" row) and no admin has
	// touched. A failed read comes back empty, and then nothing qualifies.
	let trail: any[] = [];
	try {
		const ids = candidates.map(row => String(row.id));
		trail = await dbMultiSelect(["originid", "source", "eventtype"], "auditlog",
			`origintable = 'mediafiles' AND originid IN (${ids.map(() => "?").join(",")}) AND (source = 'admin' OR eventtype = 'classified')`, ids, false);
	} catch (error) {
		logger.error(`spreadContagion - Could not read the review trail around media ${file.id}: ${error}`);
		return [];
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
	if (changed.length == 0) return [];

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
	return changed.map(row => Number(row.id));
};

interface ContagionFile extends ContagionKeys {
	id: number;
	time: number;
	checked: number;
	active: number;
	nsfw: number;
	held: number;
	banned: number;
}

interface ContagionTrail {
	originid: string | number;
	source: string;
	eventtype: string;
	new_value: string;
	payload: string;
}

// What the audit trail says about one file.
interface ContagionRecord {
	flagged: boolean;		// Last verdict was QUESTIONABLE or UNSAFE.
	verdict: string;
	held: boolean;			// Last verdict was SAFE and this rule holds the file.
	from: number;			// Flagged file that caused it, 0 when unknown.
	approved: boolean;		// An admin marked it checked.
	touched: boolean;		// An admin or a report acted on it.
}

/**
 * Sums up the audit trail of each file.
 *
 * @param trail - auditlog rows, oldest first.
 * @returns One record per media id.
 */
const readContagionTrail = (trail: ContagionTrail[]): Map<number, ContagionRecord> => {
	const records = new Map<number, ContagionRecord>();
	for (const row of trail) {
		const id = Number(row.originid);
		const record = records.get(id) || { flagged: false, verdict: "", held: false, from: 0, approved: false, touched: false };
		records.set(id, record);

		if (row.source == "admin" || row.source == "report") record.touched = true;
		if (row.source == "admin" && row.eventtype == "checked_set") record.approved = true;
		if (row.source != "classifier") continue;

		let details: any = {};
		try { details = JSON.parse(String(row.payload || "{}")).details || {}; } catch { details = {}; }

		if (row.eventtype == "classified") {
			// A rejection whose verdict can't be read counts as flagged.
			const code = details.code !== undefined ? String(details.code) : String(row.new_value) == "1" ? "0" : "";
			record.flagged = isFlaggingVerdict(code);
			record.verdict = String(details.description || "");
			record.held = code == "0" && (details.heldBy == "pubkey" || details.heldBy == "ip");
			record.from = Number(details.contagionFrom) || 0;
		}
		if (row.eventtype == "checked_unset" && !record.flagged) {
			record.held = true;
			record.from = Number(details.contagionFrom) || 0;
		}
	}
	return records;
};

const isApprovedFile = (file: ContagionFile | undefined): boolean =>
	file != undefined && file.checked == 1 && file.active == 1 && file.nsfw == 0 && file.banned == 0;

const sameUploader = (a: ContagionKeys, b: ContagionKeys): boolean =>
	(a.pubkey != "" && a.pubkey == b.pubkey) || (a.ip != "" && a.ip == b.ip);

/**
 * Held files that can go out on their own: the classifier called them SAFE, no
 * one has touched them, and every flagged file that holds them turned out fine.
 * One flagged file rejected, deleted or still pending keeps the file held.
 *
 * @param files - Files of the uploaders involved, in any state.
 * @param records - Their audit trail, from readContagionTrail.
 * @returns The ids to approve.
 */
const pickReleasableFiles = (files: ContagionFile[], records: Map<number, ContagionRecord>): number[] => {
	const byId = new Map(files.map(file => [file.id, file]));
	const flagged = files.filter(file => records.get(file.id)?.flagged);

	return files.filter(file => {
		const record = records.get(file.id);
		if (!record || !record.held || record.touched) return false;
		if (file.checked != 0 || file.active != 1 || file.nsfw != 0 || file.held != 0 || file.banned != 0) return false;

		const causes = flagged.filter(other => sameUploader(file, other) && Math.abs(other.time - file.time) <= CONTAGION_WINDOW_MS);
		if (record.from != 0 && !causes.some(cause => cause.id == record.from)) {
			const origin = byId.get(record.from);
			if (!origin) return false;
			causes.push(origin);
		}
		return causes.length > 0 && causes.every(isApprovedFile);
	}).map(file => file.id);
};

// Padded, so every list length isn't its own prepared statement.
const padded = <T>(values: T[]): T[] => {
	const list = [...values];
	while (list.length % 50 != 0) list.push(values[values.length - 1]);
	return list;
};
const marks = (values: unknown[]): string => values.map(() => "?").join(",");

const fileFields = ["id", "pubkey", "ip_address", "original_hash", "date", "checked", "active", "nsfw", "held",
	"(SELECT COUNT(*) FROM banned WHERE banned.origintable = 'mediafiles' AND banned.originid = mediafiles.id AND banned.active = '1') AS banned"];

const toContagionFile = (row: any): ContagionFile => ({
	...resolveKeys(row.pubkey, row.ip_address),
	id: Number(row.id),
	time: new Date(row.date).getTime(),
	checked: Number(row.checked),
	active: Number(row.active),
	nsfw: Number(row.nsfw) || 0,
	held: Number(row.held) || 0,
	banned: Number(row.banned) || 0,
});

const readTrail = async (ids: number[]): Promise<Map<number, ContagionRecord>> => {
	if (ids.length == 0) return new Map();
	const list = padded(ids.map(String));
	return readContagionTrail(await dbMultiSelect(["originid", "source", "eventtype", "new_value", "payload"], "auditlog",
		`origintable = 'mediafiles' AND originid IN (${marks(list)}) AND source IN ('classifier', 'admin', 'report')`, list, false, "ORDER BY id ASC"));
};

const readUploaderFiles = async (keys: ContagionKeys[], from: number, to: number): Promise<any[]> => {
	const pubkeys = [...new Set(keys.map(key => key.pubkey).filter(key => key != ""))];
	const ips = [...new Set(keys.map(key => key.ip).filter(ip => ip != ""))];
	const sides: string[] = [];
	const values: (string | number)[] = [toLocalDatetime(new Date(from)), toLocalDatetime(new Date(to))];
	if (pubkeys.length > 0) { const list = padded(pubkeys); sides.push(`pubkey IN (${marks(list)})`); values.push(...list); }
	if (ips.length > 0) { const list = padded(ips); sides.push(`TRIM(SUBSTRING_INDEX(ip_address, ',', 1)) IN (${marks(list)})`); values.push(...list); }
	if (sides.length == 0) return [];
	return await dbMultiSelect(fileFields, "mediafiles", `date >= ? AND date <= ? AND (${sides.join(" OR ")})`, values, false, `LIMIT ${CONTAGION_LIMIT + 1}`);
};

/**
 * The way back of spreadContagion. An admin approved files the classifier had
 * flagged: the uploader's other files that were only held because of them get
 * the SAFE verdict they already had. Never throws.
 *
 * @param ids - Media ids an admin just marked checked.
 * @param tenant - Tenant of the request.
 * @returns The ids of the files approved by this call.
 */
const releaseContagion = async (ids: number[], tenant: string): Promise<number[]> => {

	const released: number[] = [];
	try {
		const approvals = await readTrail(ids);
		const triggers = ids.filter(id => approvals.get(id)?.flagged);
		if (triggers.length == 0) return [];

		const list = padded(triggers);
		const pending = (await dbMultiSelect(fileFields, "mediafiles", `id IN (${marks(list)})`, list, false)).map(toContagionFile)
			.filter(file => isApprovedFile(file) && !isNaN(file.time) && (file.pubkey != "" || file.ip != ""))
			.sort((a, b) => a.time - b.time);

		// One pass per uploader and stretch of time, however many files were approved.
		while (pending.length > 0) {
			const group = [pending.shift() as ContagionFile];
			for (let i = 0; i < pending.length; ) {
				if (sameUploader(group[0], pending[i]) && pending[i].time - group[group.length - 1].time <= 2 * CONTAGION_WINDOW_MS) group.push(pending.splice(i, 1)[0]);
				else i++;
			}

			const from = group[0].time - 2 * CONTAGION_WINDOW_MS;
			const to = group[group.length - 1].time + 2 * CONTAGION_WINDOW_MS;
			const rows = await readUploaderFiles(group, from, to);
			// The held files may share only the IP, and have flagged files under other keys.
			const others = rows.map(toContagionFile).filter(file => file.checked == 0);
			if (others.length > 0) rows.push(...await readUploaderFiles(others, from, to));

			const byId = new Map(rows.map(row => [Number(row.id), row]));
			const files = [...byId.values()].map(toContagionFile);
			// A cut or failed read can miss a flagged file: leave everything held.
			if (byId.size > CONTAGION_LIMIT || !group.every(file => byId.has(file.id))) {
				logger.warn(`releaseContagion - Files around media ${group[0].id} stay held: ${byId.size > CONTAGION_LIMIT ? `more than ${CONTAGION_LIMIT} to look at` : "could not read them all"}`);
				continue;
			}
			const records = await readTrail(files.map(file => file.id));
			if (!group.every(file => records.get(file.id)?.flagged)) continue;

			for (const id of pickReleasableFiles(files, records)) {
				if (!await dbUpdate("mediafiles", { checked: "1" }, ["id", "checked", "active", "nsfw"], [id, "0", "1", "0"])) continue;
				released.push(id);
				const row = byId.get(id);
				await logAuditEvent({
					eventtype: "checked_set",
					origintable: "mediafiles",
					originid: id,
					actor: "classifier",
					source: "classifier",
					tenant: tenant,
					pubkey: String(row.pubkey || ""),
					filehash: String(row.original_hash || ""),
					previous_value: "0",
					new_value: "1",
					action: "SAFE verdict restored, the flagged files of the uploader were approved",
					reason: RELEASED_REASON,
					details: { releasedBy: group.map(file => file.id).slice(0, 50) },
				});
			}

			await clearSuspect(group, files, records);
		}
	} catch (error) {
		logger.error(`releaseContagion - Could not release the files held by ${ids.length} approved file(s): ${error}`);
	}

	if (released.length > 0) logger.info(`releaseContagion - ${released.length} held file(s) approved after the review of ${ids.length} file(s)`);
	return released;
};

// New uploads stop waiting too, once no flagged file of the last day is left.
const clearSuspect = async (group: ContagionFile[], files: ContagionFile[], records: Map<number, ContagionRecord>): Promise<void> => {
	const flagged = files.filter(file => records.get(file.id)?.flagged);
	const entries = new Set<string>();
	for (const file of group) {
		if (file.pubkey != "" && flagged.every(other => other.pubkey != file.pubkey || isApprovedFile(other))) entries.add(`pubkey:${file.pubkey}`);
		if (file.ip != "" && flagged.every(other => other.ip != file.ip || isApprovedFile(other))) entries.add(`ip:${file.ip}`);
	}
	for (const entry of entries) {
		const key = `moderation:suspect:${entry}`;
		// The key holds the last flagged file: one outside this review keeps it.
		const last = Number(await redisCore.get(key));
		if (last && flagged.some(file => file.id == last)) await redisCore.del(key);
	}
};

/**
 * An admin took back the approval of a flagged file (undo, NSFW or a ban): what
 * it had released goes back to pending. Never throws.
 *
 * @param ids - Media ids of the action.
 * @param tenant - Tenant of the request.
 * @returns The ids of the files sent back to pending.
 */
const reholdContagion = async (ids: number[], tenant: string): Promise<number[]> => {
	const held: number[] = [];
	try {
		const records = await readTrail(ids);
		const triggers = ids.filter(id => records.get(id)?.flagged && records.get(id)?.approved);
		if (triggers.length == 0) return [];
		const list = padded(triggers);
		const rows = await dbMultiSelect(["id", "pubkey", "ip_address", "date"], "mediafiles", `id IN (${marks(list)})`, list, false);
		for (const row of rows) held.push(...await spreadContagion(row as any, records.get(Number(row.id))?.verdict || "", tenant));
	} catch (error) {
		logger.error(`reholdContagion - Could not hold the files around ${ids.length} file(s) again: ${error}`);
	}
	return held;
};

export { getContagionKeys, getContagionWindow, pickContagionFiles, isFlaggingVerdict, getSuspectHold, spreadContagion, readContagionTrail, pickReleasableFiles, releaseContagion, reholdContagion, toLocalDatetime, HELD_REASON, ContagionFile };
