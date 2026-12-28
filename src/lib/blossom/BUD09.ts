
import { Event } from "nostr-tools";
import { Request } from "express";
import { logger } from "../logger.js";
import { BUDKinds, BUD09_reportTypes } from "../../interfaces/blossom.js";
import { ResultMessagev2 } from "../../interfaces/server.js";
import { MetadataEvent } from "../../interfaces/relay.js";
import { getClientInfo } from "../security/ips.js";
import { getDomainId } from "../security/domain.js";
import { isEventValid } from "../nostr/core.js";
import { storeEvents } from "../relay/database.js";
import { dbMultiSelect, dbUpdate } from "../database/core.js";
import { logAuditEvent } from "../audit/core.js";
import { isPubkeyAllowed } from "../authorization.js";
import { initRedis } from "../redis/client.js";
import { purgeServedFiles } from "../servecache.js";

const redisCore = await initRedis(0, false);

// Blobs one reporter (key or address) can hide per day. Past it the reports are
// still stored and notified, and an admin decides.
const MAX_REPORT_HIDES = 10;
const REPORT_HIDES_SECONDS = 86400;

// An IPv6 client has a whole /64 to pick addresses from: it counts as one.
const reporterNetwork = (ip: string): string => {
	if (!ip.includes(":")) return ip;
	const [head, tail] = ip.split("::");
	const groups = head == "" ? [] : head.split(":");
	const last = tail ? tail.split(":") : [];
	if (tail !== undefined) while (groups.length + last.length < 8) groups.push("0");
	return groups.concat(last).slice(0, 4).join(":");
};

/**
 * Why a csam report must not hide the blob by itself, or "" when it can.
 * Without Redis there is no count, and the blob is hidden.
 *
 * @param affected - The mediafile rows of the blob.
 * @param reporter - Pubkey of the reporter.
 * @param ip - Address of the reporter.
 */
const getHideRefusal = async (affected: any[], reporter: string, ip: string): Promise<string> => {

	const served = affected.filter(row => row.active == 1);
	if (served.length == 0) return "";

	// Hidden by a report before and served again: an admin already looked at it.
	for (const row of served) {
		if (row.checked != 1) continue;
		const earlier = await dbMultiSelect(["id"], "auditlog", "origintable = 'mediafiles' AND originid = ? AND eventtype = 'deactivated' AND source = 'report'", [String(row.id)], true);
		if (earlier.length > 0) return "already reviewed after an earlier report";
	}

	const byKey = await redisCore.incrementWithExpire(`reporthides:key:${reporter}`, REPORT_HIDES_SECONDS);
	const byIp = ip != "" ? await redisCore.incrementWithExpire(`reporthides:ip:${reporterNetwork(ip)}`, REPORT_HIDES_SECONDS) : 0;
	return (byKey ?? 0) > MAX_REPORT_HIDES || (byIp ?? 0) > MAX_REPORT_HIDES ? "too many reports from the same reporter today" : "";
};

/**
 * Parses a NIP-56 / BUD-09 blob report event (kind 1984) and checks if it is valid. Visit for more information:
 * https://github.com/hzrd149/blossom/blob/master/buds/09.md
 *
 * The report event is a signed kind 1984 event with one or more `x` tags
 * listing the blob sha256 hashes being reported. The optional second value of
 * each `x` tag is the NIP-56 report type (nudity, malware, profanity, illegal,
 * spam, csam, other). The event content is a human-readable explanation.
 *
 * @param reportEvent - The BUD-09 report event.
 * @param req - The request object.
 * @returns A promise that resolves to a ResultMessagev2 indicating success or the rejection reason.
 */
const isBUD09ReportValid = async (reportEvent: Event, req: Request): Promise<ResultMessagev2> => {

	// Check if event is valid (id, sig, basic shape). created_at must be in the
	// past (30 s of clock skew), with no maximum age: a report can be signed long before it is sent.
	try {
		const validEvent = await isEventValid(reportEvent, Number.MAX_SAFE_INTEGER, 30);
		if (validEvent.status !== "success") {
			logger.debug(`isBUD09ReportValid - Report event is not valid: ${validEvent.message}`, "|", getClientInfo(req).ip);
			return {status: "error", message: `Report event is not valid: ${validEvent.message}`};
		}
	} catch (error) {
		logger.error(`isBUD09ReportValid - Internal server error: ${error}`, "|", getClientInfo(req).ip);
		return {status: "error", message: "Report event is not valid"};
	}

	// Check if report kind is valid (Must be 1984).
	try {
		const eventkind: number = +reportEvent.kind;
		if (eventkind == null || eventkind == undefined || eventkind != BUDKinds.BUD09_report) {
			logger.debug(`isBUD09ReportValid - Report event kind is not 1984, event: ${reportEvent.id}, kind: ${eventkind} | ${getClientInfo(req).ip}`);
			return {status: "error", message: "Report event kind is not 1984"};
		}
	} catch (error) {
		logger.error(`isBUD09ReportValid - Internal server error: ${error}`, "|", getClientInfo(req).ip);
		return {status: "error", message: "Report event kind is not 1984"};
	}

	// At least one `x` tag with a valid sha256 hex must be present.
	const xTags = reportEvent.tags.filter(tag => tag[0] === "x" && /^[a-f0-9]{64}$/i.test(tag[1] || ""));
	if (xTags.length == 0) {
		logger.debug(`isBUD09ReportValid - Report event has no x tag with a valid sha256 | ${getClientInfo(req).ip}`);
		return {status: "error", message: "Report event has no x tag with a valid sha256"};
	}

	return {status: "success", message: "Report event is valid"};
}

// Files a report can name. Each one is looked for, and written down in the audit log.
const REPORT_FILES_MAX = 50;

/**
 * Persists a validated BUD-09 report event into the existing `events` /
 * `eventtags` / `eventmetadata` tables (same store the relay uses for nostr
 * events) and, for any `csam`-typed `x` tag, immediately marks the matching
 * mediafile rows as `active = 0` so they stop being served until an admin
 * reviews them, up to a daily limit per reporter (admins have none).
 * `csam` and `illegal` tags also leave a record in the
 * `notifications` table and reach the operator through it. Other report types
 * are stored without taking action.
 *
 * Duplicates of the same `event_id` are silently ignored (UNIQUE constraint
 * on `events.event_id`).
 *
 * @param reportEvent - A previously validated kind 1984 event.
 * @param req - The request object (used for tenant resolution and log prefixes).
 * @returns A promise that resolves to true if the event was persisted.
 */
const saveBlobReport = async (reportEvent: Event, req: Request): Promise<boolean> => {

	const named = new Set<string>();
	const xTags = reportEvent.tags.filter(tag => {
		const hash = tag[0] === "x" && /^[a-f0-9]{64}$/i.test(tag[1] || "") ? tag[1].toLowerCase() : "";
		if (hash == "" || named.has(`${hash}:${tag[2] || ""}`) || named.size >= REPORT_FILES_MAX) return false;
		named.add(`${hash}:${tag[2] || ""}`);
		return true;
	});
	if (xTags.length == 0) {
		logger.debug(`saveBlobReport - No reportable x tag in event ${reportEvent.id} | ${getClientInfo(req).ip}`);
		return false;
	}

	// Persist via the relay's bulk-insert path so we get events + eventtags +
	// eventmetadata wiring for free. Reports are scoped to the tenant of the
	// hostname that received the HTTP request.
	const tenantid = await getDomainId(req.hostname) || 1;
	const metadataEvent: MetadataEvent = { ...reportEvent, tenantid };

	try {
		const inserted = await storeEvents(metadataEvent);
		if (inserted == 0) {
			logger.debug(`saveBlobReport - storeEvents inserted 0 rows (likely duplicate event_id): ${reportEvent.id}`);
			return false;
		}
	} catch (error) {
		logger.error(`saveBlobReport - Internal server error: ${error}`, "|", getClientInfo(req).ip);
		return false;
	}

	// A report from an admin pubkey takes the blob out of service until it is
	// reviewed again: inactive and not checked, whatever the report type.
	const isAdminReport = await isPubkeyAllowed(reportEvent.pubkey);
	if (isAdminReport) {
		for (const tag of xTags) await holdForReview(tag[1].toLowerCase(), reportEvent, req);
	}

	// CSAM-typed x tags trigger an immediate auto-hide of the matching blobs.
	// Hiding is reversible (active flag), it is not a permanent ban; admins
	// still need to review and decide.
	for (const tag of xTags) {
		const blobHash = tag[1].toLowerCase();
		const tagType = tag[2] && BUD09_reportTypes.includes(tag[2]) ? tag[2] : "other";

		if (tagType != "csam" && tagType != "illegal") continue;

		// Rows are resolved before hiding them so the record says exactly which
		// ones were affected, who uploaded them and what their state was.
		let affected: any[] = [];
		try {
			// A transformed file is served (and reported) under its final hash, stored under the upload one.
			affected = await dbMultiSelect(["id", "pubkey", "ip_address", "active", "checked", "filename", "hash", "original_hash", "mimetype"], "mediafiles", "(original_hash = ? OR hash = ?)", [blobHash, blobHash], false);
		} catch (error) {
			logger.error(`saveBlobReport - Cannot resolve mediafile rows for blob ${blobHash}: ${error}`);
		}

		let hideRefusal = "";
		if (tagType == "csam" && !isAdminReport) {
			try {
				hideRefusal = await getHideRefusal(affected, reportEvent.pubkey, getClientInfo(req).ip);
			} catch (error) {
				logger.error(`saveBlobReport - Cannot check the hide limit for blob ${blobHash}: ${error}`);
			}
			if (hideRefusal != "") logger.warn(`saveBlobReport - CSAM report not hidden, ${hideRefusal} | blob: ${blobHash} | reporter: ${reportEvent.pubkey} | ${getClientInfo(req).ip}`);
		}

		if (tagType == "csam" && hideRefusal == "") {
			try {
				const updatedOriginal = await dbUpdate("mediafiles", {"active": 0}, ["original_hash"], [blobHash]);
				const updatedServed = await dbUpdate("mediafiles", {"active": 0}, ["hash"], [blobHash]);
				const updated = updatedOriginal || updatedServed;
				if (updated) {
					logger.warn(`saveBlobReport - CSAM report received, auto-hid mediafile rows for blob ${blobHash} | reporter: ${reportEvent.pubkey} | ${getClientInfo(req).ip}`);
					// Hidden in the database only stops new hits: the serve cache and the CDN still hold it.
					void purgeServedFiles(affected.map(row => ({ filename: String(row.filename || ""), hash: row.hash, original_hash: row.original_hash, pubkey: row.pubkey, mimetype: row.mimetype })), { priority: 1, csam: true });

					// The hide is a state change of its own, and the trail has to
					// answer "who deactivated this file" without going through the
					// report that caused it.
					for (const row of affected) {
						if (row.active == 0) continue;
						await logAuditEvent({eventtype: "deactivated", origintable: "mediafiles", originid: row.id, actor: "system", source: "report", tenant: req.hostname, pubkey: row.pubkey || "", filehash: blobHash, previous_value: row.active, new_value: 0, reason: `Auto-hidden by a BUD-09 csam report from ${reportEvent.pubkey}`, details: {reporteventid: reportEvent.id}});
					}
				}
			} catch (error) {
				logger.error(`saveBlobReport - Failed to auto-hide CSAM-reported blob ${blobHash}: ${error}`);
			}
		}

		const eventtype = tagType == "csam" ? "csam_report" : "illegal_report";
		const action = tagType == "csam"
			? hideRefusal != "" ? `none, ${hideRefusal}` : (affected.length > 0 ? `${affected.length} mediafile row(s) hidden (active = 0)` : "nothing to hide, no mediafile row matched the blob")
			: "none, report stored for review";
		const details = {
			reporttype: tagType,
			reporterpubkey: reportEvent.pubkey,
			reporterip: getClientInfo(req).ip,
			reporteventid: reportEvent.id,
			reportcontent: (reportEvent.content || "").substring(0, 500),
			affectedrows: affected.length,
		};

		// The actor is the reporter, the pubkey and the ip belong to the uploader:
		// the report is what happened, the file is what it happened to.
		if (affected.length == 0) {
			await logAuditEvent({eventtype: eventtype, origintable: "mediafiles", originid: "0", actor: reportEvent.pubkey, source: "report", tenant: req.hostname, pubkey: "", ip: "", filehash: blobHash, action: action, reason: `BUD-09 report type '${tagType}' on blob ${blobHash}`, details: details});
			continue;
		}

		for (const row of affected) {
			await logAuditEvent({eventtype: eventtype, origintable: "mediafiles", originid: row.id, actor: reportEvent.pubkey, source: "report", tenant: req.hostname, pubkey: row.pubkey || "", ip: row.ip_address || "", filehash: blobHash, action: action, reason: `BUD-09 report type '${tagType}' on blob ${blobHash}`, details: details});
		}
	}

	logger.info(`saveBlobReport - Stored report event ${reportEvent.id} covering ${xTags.length} blob(s) | ${getClientInfo(req).ip}`);
	return true;
}

/**
 * Deactivates and unchecks every mediafile row of a blob reported by an admin,
 * so it stops being served and goes back to review.
 *
 * @param blobHash - Reported sha256, original or served.
 * @param reportEvent - The kind 1984 event.
 * @param req - The request, for tenant and ip.
 */
const holdForReview = async (blobHash: string, reportEvent: Event, req: Request): Promise<void> => {

	let rows: any[] = [];
	try {
		rows = await dbMultiSelect(["id", "pubkey", "filename", "active", "checked", "hash", "original_hash", "mimetype"], "mediafiles", "(original_hash = ? OR hash = ?)", [blobHash, blobHash], false);
	} catch (error) {
		logger.error(`holdForReview - Cannot resolve mediafile rows for blob ${blobHash}: ${error}`);
		return;
	}

	for (const row of rows) {
		if (row.active == 0 && row.checked == 0) continue;
		try {
			await dbUpdate("mediafiles", {"active": 0, "checked": 0}, ["id"], [row.id]);
		} catch (error) {
			logger.error(`holdForReview - Cannot hold mediafile ${row.id}: ${error}`);
			continue;
		}
		if (row.filename) await redisCore.delByPattern(`*${row.filename}*`);
		await redisCore.delByPattern(`*${blobHash}*`);

		const reason = `Held for review by an admin report from ${reportEvent.pubkey}`;
		if (row.active != 0) await logAuditEvent({eventtype: "deactivated", origintable: "mediafiles", originid: row.id, actor: reportEvent.pubkey, source: "admin", tenant: req.hostname, pubkey: row.pubkey || "", filehash: blobHash, previous_value: row.active, new_value: 0, reason: reason, details: {reporteventid: reportEvent.id}});
		if (row.checked != 0) await logAuditEvent({eventtype: "checked_unset", origintable: "mediafiles", originid: row.id, actor: reportEvent.pubkey, source: "admin", tenant: req.hostname, pubkey: row.pubkey || "", filehash: blobHash, previous_value: row.checked, new_value: 0, reason: reason, details: {reporteventid: reportEvent.id}});
	}

	// The serve cache went above; the CDN copies go here, for every row at once.
	void purgeServedFiles(rows.map(row => ({ filename: String(row.filename || ""), hash: row.hash, original_hash: row.original_hash, pubkey: row.pubkey, mimetype: row.mimetype })), { localCache: false });

	logger.info(`holdForReview - Blob ${blobHash} held for review (${rows.length} row(s)) | reporter: ${reportEvent.pubkey}`);
};

export { isBUD09ReportValid, saveBlobReport };
