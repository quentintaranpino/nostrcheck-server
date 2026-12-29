import { Request, Response } from "express";
import { Readable, pipeline } from "stream";
import path from "path";
import validator from "validator";
import fs from "fs";
import crypto from "crypto";
import { Event } from "nostr-tools";

import { dbDelete, dbInsert, dbMultiSelect, dbSelect, dbUpdate } from "../lib/database/core.js";
import { logger } from "../lib/logger.js";
import { noteRefusal } from "../lib/refusals.js";
import { getNostrToken, parseAuthHeader } from "../lib//authorization.js";
import { hasAccount } from "../lib/accounts.js";
import { uploadReference } from "../lib/payments/ledger.js";
import { getUploadType, getFileMimeType, plainMime, standardMediaConversion, prepareLegacMediaEvent, getMediaDimensions, getExtension, getMimeType, getAllowedMimeTypes, getFileUrl, getMediaUrl } from "../lib/media.js"
import { getMediaQueue, isMediaQueueFull } from "../lib/media.js";
import { MediaJob, LegacyMediaReturnMessage, UploadStatus, UploadMode, MediaStatus, FileData} from "../interfaces/media.js";
import { ResultMessage, ResultMessagev2 } from "../interfaces/server.js";
import { NIP94_data, NIP96_event, NIP96_processing } from "../interfaces/nostr.js";
import { PrepareNIP96_event, PrepareNIP96_listEvent } from "../lib/nostr/NIP96.js";
import { createSlots, generateQRCode, getNewDate, parseBoolean } from "../lib/utils.js";
import { generateBlurhash, generatefileHashfrombuffer, hashString } from "../lib/hash.js";
import { dropFileTags } from "../lib/filetags.js";
import { deleteStoredFile, getFilePath, getLocalFilePath, getUploadName } from "../lib/storage/core.js";
import { acquireLock } from "../lib/storage/locks.js";
import { isTorExit } from "../lib/security/tor.js";
import { deleteLocalFile, getLocalThumbnail, saveTmpFile, thumbnailWidths, thumbnailHeights } from "../lib/storage/local.js";
import { getRemoteFile } from "../lib/storage/remote.js";
import { emptyTransaction, Transaction } from "../interfaces/payments.js";
import { calculateSatoshi, checkTransaction, claimPaidQuote, claimTransaction, getUnpaidInvoices, priceUpload, quoteTransaction, returnToQuote, updateAccountId } from "../lib/payments/core.js";
import { areDepositsOpen } from "../lib/payments/deposit.js";
import { checkLightningProof } from "../lib/blossom/BUD07.js";
import { BlobDescriptor, BUDKinds } from "../interfaces/blossom.js";
import { prepareBlobDescriptor } from "../lib/blossom/BUD02.js";
import { blossomRequestPath, getBlossomRoute, getUploadEndpoint, parseRangeHeader } from "../lib/blossom/BUD01.js";
import { isAnyEntityBanned, isEntityBanned } from "../lib/security/banned.js";
import { mirrorFile } from "../lib/blossom/BUD04.js";
import { closeUploadJob, openUploadJob, readUploadJob, wantsDeferred } from "../lib/blossom/deferred.js";
import { isBUD09ReportValid, saveBlobReport } from "../lib/blossom/BUD09.js";
import { parseMirrorSources, resolveAuthorSources } from "../lib/blossom/BUD13.js";
import { logAuditEvent } from "../lib/audit/core.js";
import { moderateFile } from "../lib/moderation/core.js";
import { QUARANTINED } from "../lib/moderation/copies.js";
import { askPlugins, tellPlugins } from "../lib/plugins/core.js";
import { asSentence, headerText } from "../lib/plugins/manifest.js";
import { setAuthCookie } from "../lib/frontend.js";
import { addIpInfraction, isIpAllowed } from "../lib/security/ips.js";
import { getConfig, isModuleEnabled } from "../lib/config/core.js";
import { initRedis } from "../lib/redis/client.js";
import { isCloudflarePurgeReady } from "../lib/security/cfpurge.js";
import { cdnCacheValue, isPurgedForm, purgedNames, purgeServedFiles } from "../lib/servecache.js";
import { countDownload } from "../lib/downloads.js";
import { checkUploadQuota, reserveUploadQuota, UNSTORED_STATUS } from "../lib/quota.js";

const redisCore = await initRedis(0, false);

/**
 * Where clause for the rows that can answer a Blossom request for a hash
 * (GET / HEAD /<sha256>). The row whose served bytes hash to the request comes first.
 */
const blobLookup = (hash: string): { where: string, values: string[] } => {
	// TENTATIVE: `OR original_hash = ?` keeps links published with the upload hash of a
	// transformed file (PUT /media, NIP-96) serving the converted bytes, as they did before
	// the descriptor switched to the final hash. To go strict (404 for those), drop the OR
	// and its value: `hash = ?` with [hash].
	return { where: "(hash = ? OR original_hash = ?) ORDER BY (hash = ?) DESC, id DESC", values: [hash, hash, hash] };
};

const blurhashSlots = createSlots(2);

// Rows of one blob looked at per request. A blob has a handful (one per uploader).
const BLOB_ROWS_LIMIT = 20;

// Reading a file never makes its first invoice: one uploaded for free stays free.
const hasInvoice = (transactionid: unknown): boolean => Number(transactionid) > 0;

// Waiting for payment: the row has an invoice and it isn't paid.
const isRowUnpaid = async (row: any, tenant: string): Promise<boolean> => {
	if (!isModuleEnabled("payments", tenant) || !row.transactionid || row.transactionid == "0") return false;
	const transaction = await dbMultiSelect(["paid"], "transactions", "id = ?", [row.transactionid], true);
	return transaction.length > 0 && transaction[0].paid != "1";
};

/**
 * Resolves a Blossom request for a hash against every row of the blob, not only the
 * newest. A ban of the file is for everyone, one of an uploader takes away only
 * their rows (isFileBanned); of the rest the first row that can be served (active, not held for review,
 * not waiting for payment) answers, so a held Tor re-upload or an unpaid copy can't
 * hide a good public one. Without such a row, the best match answers and its state
 * gives the refusal. Used by GET and HEAD.
 *
 * @param hash - The requested sha256.
 * @param fields - The mediafiles fields the caller needs.
 * @param tenant - The request hostname.
 * @param name - The last segment of the path. <hash>.c.<ext> and <hash>.o.<ext> are stored
 * names of their own (pickStoredName) and get that file.
 * @returns The row to answer from and its serve state, or null when no row matches.
 */
const resolveBlob = async (hash: string, fields: string[], tenant: string, name: string = ""): Promise<{ row: any, state: ServeState } | null> => {
	const lookup = blobLookup(hash);
	const queryFields = [...new Set([...fields, "id", "filename", "pubkey", "hash", "original_hash", "active", "held", "checked", "transactionid"])];
	let rows = await dbMultiSelect(queryFields, "mediafiles", lookup.where, lookup.values, false, `LIMIT ${BLOB_ROWS_LIMIT}`);
	// Uploads from before the hash columns (2023) have hash and original_hash NULL: their
	// filename is the hash, and /<sha256>.ext 404ed for all of them.
	if (rows.length == 0) {
		rows = await dbMultiSelect(queryFields, "mediafiles", "hash IS NULL AND (filename = ? OR filename LIKE ?) ORDER BY id DESC", [hash, `${hash}.%`], false, `LIMIT ${BLOB_ROWS_LIMIT}`);
	}
	if (rows.length == 0) return null;

	let banned = await areRowsBanned(rows, hash);
	if (banned && !await isFileBanned(rows, hash)) {
		const allowed = await withoutBanned(rows);
		banned = allowed.length == 0;
		if (!banned) rows = allowed;
	}

	let servable = rows;
	if (/^[a-f0-9]{64}\.[co]\.[a-z0-9]+$/i.test(name)) {
		const named = rows.filter(row => String(row.filename).toLowerCase() == name.toLowerCase());
		if (named.length > 0) servable = named;
	}

	let chosen = servable[0];
	for (const row of servable) {
		if (row.active == "1" && !(row.held == "1" && row.checked != "1") && !(await isRowUnpaid(row, tenant))) {
			chosen = row;
			break;
		}
	}

	return { row: chosen, state: { banned, held: chosen.held == "1" && chosen.checked != "1", inactive: chosen.active != "1" } };
};

// Auth failures that are server policy (403) rather than a bad token (401): the token is
// valid but its pubkey is banned, inactive or not allowed here (isPubkeyValid).
const isPolicyRefusal = (message: string): boolean => /pubkey is not valid/i.test(message);

// Longest a mirror request may spend downloading, across all its sources.
const MIRROR_DEADLINE_MS = 120000;

/**
 * Whether moderation hid a file with these bytes, uploaded or served, whoever uploaded it.
 * A failed upload is inactive too, but nobody hid it. Nor the files that went with the ban of
 * their uploader: those are looked at one by one, and other people have the same ones.
 */
const isBlobHidden = async (hash: string): Promise<boolean> => {
	const rows = await dbMultiSelect(["id", "pubkey"], "mediafiles", "(original_hash = ? OR hash = ?) AND active = '0' AND status NOT IN ('error', 'failed')", [hash, hash], false);
	for (const row of rows) {
		if (!row.pubkey || !await isEntityBanned(String(row.pubkey), "registered")) return true;
		const last = await dbMultiSelect(["action"], "auditlog", "origintable = 'mediafiles' AND originid = ? AND eventtype = 'deactivated' ORDER BY id DESC", [row.id], true);
		if (last[0]?.action != QUARANTINED) return true;
	}
	return false;
};

// X-Reason of a file hidden by moderation, on upload and delete.
const HIDDEN_REASON = "File blocked by moderation";

// X-Reason of a banned blob on Blossom routes.
const BLOCKED_REASON = "Blocked for legal reasons";

/**
 * How a banned file is refused, for GET and HEAD. Blossom routes (/<sha256> at the root)
 * answer a refusal by policy with 403 (BUD-01); NIP-96 and legacy URLs keep 451.
 */
const bannedRefusal = (req: Request, isBlossomLookup: boolean): { code: number, reason: string } =>
	isBlossomLookup && getBlossomRoute(blossomRequestPath(req)) != null ? { code: 403, reason: BLOCKED_REASON } : { code: 451, reason: "File is banned" };

interface ServeState {
	banned: boolean;
	held: boolean;
	inactive: boolean;
}

/**
 * What stops a stored file from being served, checked the same way by GET and HEAD:
 * the file or its uploader banned, held for review (guest upload through Tor), inactive.
 */
const getServeState = async (row: any): Promise<ServeState> => {
	let banned = await areRowsBanned([row]);
	// The same bytes banned through somebody else's upload: refused by hash, so by this URL too.
	if (!banned && row.hash) {
		banned = await isFileBanned(await dbMultiSelect(["id", "pubkey", "original_hash"], "mediafiles", "hash = ?", [row.hash], false, `LIMIT ${BLOB_ROWS_LIMIT}`));
	}
	return { banned, held: row.held == "1" && row.checked != "1", inactive: row.active != "1" };
};

// Registered id of an uploader, remembered for a minute. An account ban is keyed
// by that id, and asking for it was a query on every GET that missed the serve
// cache. A ban also writes the key by hex, so one made meanwhile still shows.
const REGISTERED_ID_MS = 60000;
const REGISTERED_ID_MAX = 5000;
const registeredIds = new Map<string, { id: string, at: number }>();

const getRegisteredId = async (hex: string): Promise<string> => {
	const known = registeredIds.get(hex);
	if (known && Date.now() - known.at < REGISTERED_ID_MS) return known.id;
	const found = await dbMultiSelect(["id"], "registered", "hex = ?", [hex], true);
	const id = found.length > 0 ? String(found[0].id) : "";
	if (registeredIds.size >= REGISTERED_ID_MAX) registeredIds.clear();
	registeredIds.set(hex, { id, at: Date.now() });
	return id;
};

// The ids of several uploaders in one query, for the listings.
const loadRegisteredIds = async (hexes: string[]): Promise<void> => {
	const unknown = [...new Set(hexes)].filter(hex => Date.now() - (registeredIds.get(hex)?.at || 0) >= REGISTERED_ID_MS);
	if (unknown.length < 2) return;
	const found = await dbMultiSelect(["id", "hex"], "registered", `hex IN (${unknown.map(() => "?").join(",")})`, unknown, false);
	const ids = new Map(found.map(row => [String(row.hex), String(row.id)]));
	if (registeredIds.size + unknown.length >= REGISTERED_ID_MAX) registeredIds.clear();
	for (const hex of unknown) registeredIds.set(hex, { id: ids.get(hex) || "", at: Date.now() });
};

/**
 * Leaves out of a listing the files a GET would refuse as banned.
 * One Redis round trip when there are none, which is nearly always.
 */
const withoutBanned = async (rows: any[]): Promise<any[]> => {
	const kept: any[] = [];
	for (let i = 0; i < rows.length; i += 500) {
		const chunk = rows.slice(i, i + 500);
		await loadRegisteredIds(chunk.filter(row => row.pubkey != null).map(row => String(row.pubkey)));
		if (!await areRowsBanned(chunk)) { kept.push(...chunk); continue; }
		const banned = await Promise.all(chunk.map(row => areRowsBanned([row])));
		kept.push(...chunk.filter((_, n) => !banned[n]));
	}
	return kept;
};

/**
 * Whether any of these rows is banned: by row id, by either hash, or through its
 * uploader (registered id, or hex for the unregistered). Every key of every row
 * goes in one Redis round trip; it was up to five per row, plus a query.
 * @param rows - mediafiles rows with id, hash, original_hash and pubkey.
 * @param hash - A requested hash to check as well, if any.
 */
const areRowsBanned = async (rows: any[], hash: string = ""): Promise<boolean> => {
	const entities: { id: string | number | null | undefined, table: string }[] = [];
	if (hash != "") entities.push({ id: hash, table: "mediafiles" });
	for (const row of rows) {
		entities.push({ id: row.id, table: "mediafiles" }, { id: row.original_hash, table: "mediafiles" }, { id: row.hash, table: "mediafiles" });
		if (row.pubkey == null) continue;
		entities.push({ id: row.pubkey, table: "registered" }, { id: await getRegisteredId(String(row.pubkey)), table: "registered" });
	}
	return await isAnyEntityBanned(entities);
};

/**
 * Whether these bytes are banned for everybody: the file itself, or an uploader banned for
 * something that reaches the files they had (banned:uploads, see lib/security/banned.ts).
 */
const isFileBanned = async (rows: any[], hash: string = ""): Promise<boolean> => await isAnyEntityBanned([
	{ id: hash, table: "mediafiles" },
	...rows.flatMap(row => [{ id: row.id, table: "mediafiles" }, { id: row.original_hash, table: "mediafiles" }, { id: row.hash, table: "mediafiles" }, { id: row.pubkey, table: "uploads" }]),
]);

const uploadMedia = async (req: Request, res: Response, version: string, mode: UploadMode): Promise<Response> => {
	// Locks taken on the way: let go before the file is processed, and on every early exit.
	const locks: (() => void)[] = [];
	try {
		return await handleUpload(req, res, version, mode, locks);
	} finally {
		locks.forEach(release => release());
	}
};

const handleUpload = async (req: Request, res: Response, version: string, mode: UploadMode, locks: (() => void)[]): Promise<Response> => {

	// Check if the request IP is allowed (already done by ipGateMiddleware on routes that read a file body)
	const reqInfo = res.locals.reqInfo ?? await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.debug(`uploadMedia - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		res.setHeader("X-Reason", reqInfo.comments);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

	// Check if current module is enabled
	if (!isModuleEnabled("media", req.hostname)) {
        logger.info(`uploadMedia - Attempt to access a non-active module: media | IP:`, reqInfo.ip);
		res.setHeader("X-Reason", "Module is not enabled");
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	logger.info(`uploadMedia - Request from:`, reqInfo.ip);

	// BUD-13: PUT /<sha256> uploads and POST /<sha256> mirrors, both bound to the hash in the path.
	const pathHash = mode === "blossom" && typeof req.params?.id === "string" ? req.params.id.toLowerCase() : "";
	const isPathMirror = pathHash != "" && req.method === "POST";
	// By route, not by the text of the URL: `/upload/` and `/mirror/` are the same endpoints.
	const uploadEndpoint = pathHash != "" ? "upload" : getUploadEndpoint(req.method, req.path);
	const isMirror = uploadEndpoint == "mirror" || isPathMirror;
	if (pathHash != "" && !isPathMirror && req.query.url !== undefined) {
		res.setHeader("X-Reason", "url query parameter not allowed on PUT /<sha256>");
		return res.status(400).send({status: MediaStatus[1], message: "url query parameter not allowed on PUT /<sha256>"});
	}

	// BUD-13: the path segment is the lowercase hex sha256 itself, no extension.
	if (pathHash != "" && !/^[a-f0-9]{64}$/.test(req.path.split("/").pop() || "")) {
		logger.debug(`uploadMedia - 400 Bad request - Malformed sha256 path: ${req.path}`, "|", reqInfo.ip);
		res.setHeader("X-Reason", "Path must be a lowercase hex sha256 without extension");
		return res.status(400).send({status: MediaStatus[1], message: "Path must be a lowercase hex sha256 without extension"});
	}

	// Content checks on the received body come before auth: a body that doesn't hash to
	// what the request claims is a 409 (BUD-02 X-SHA-256, BUD-13 path), whatever the token says.
	const rawFile = mode === "blossom" && !isMirror && Array.isArray(req.files) && req.files.length > 0 ? req.files[0] : null;
	// Hashing 100 MB blocks the loop ~0.3 s: once per body.
	let rawBodyHash = "";
	if (rawFile) {
		const bodyHash = crypto.createHash("sha256").update(rawFile.buffer).digest("hex");
		rawBodyHash = bodyHash;
		const xSha256 = Array.isArray(req.headers["x-sha-256"]) ? req.headers["x-sha-256"][0] : req.headers["x-sha-256"];
		if (xSha256 !== undefined && !/^[a-f0-9]{64}$/.test(xSha256)) {
			res.setHeader("X-Reason", "Malformed X-SHA-256 header");
			return res.status(400).send({status: MediaStatus[1], message: "Malformed X-SHA-256 header"});
		}
		if (xSha256 !== undefined && xSha256 != bodyHash) {
			logger.debug(`uploadMedia - 409 Conflict - X-SHA-256 does not match the body: ${xSha256} <> ${bodyHash}`, "|", reqInfo.ip);
			res.setHeader("X-Reason", "X-SHA-256 does not match the request body");
			return res.status(409).send({status: MediaStatus[1], message: "X-SHA-256 does not match the request body"});
		}
		if (pathHash != "" && rawFile.buffer.length > 0 && bodyHash != pathHash) {
			logger.debug(`uploadMedia - 409 Conflict - Body does not match the path: ${pathHash} <> ${bodyHash}`, "|", reqInfo.ip);
			res.setHeader("X-Reason", "Blob hash mismatch");
			return res.status(409).send({status: MediaStatus[1], message: "Blob hash mismatch"});
		}
	}

	// Check if authorization header is valid. The Blossom `t` tag must be the verb
	// of the endpoint (BUD-11 table): `media` for PUT /media, `upload` for every
	// other upload, PUT /mirror included (BUD11.ts maps the mirror endpoint to it).
	const eventHeader = await parseAuthHeader(req, uploadEndpoint, false, false, false);
	if (eventHeader.status != "success") {
		if(version != "v2"){return res.status(401).send({"result": false, "description" : eventHeader.message});}
		// A valid signature from a pubkey this server refuses (banned, ...) is policy: 403.
		// Everything else, x tags that don't cover the blob included, is invalid auth: 401 (BUD-11).
		const code = isPolicyRefusal(eventHeader.message) ? 403 : 401;
		const result : ResultMessagev2 = {
			status: MediaStatus[1],
			message: eventHeader.message
		}
		logger.debug(`uploadMedia - Invalid authorization header:`, eventHeader.message, "|", reqInfo.ip);
		res.setHeader("X-Reason", eventHeader.message);
		return res.status(code).send(result);

	}

	// Reject cross-kind requests: Blossom endpoints want kind 24242, NIP-96 wants kind 27235.
	const expectedKind = mode === "blossom" ? BUDKinds.BUD11_auth : 27235;
	if (eventHeader.kind != expectedKind) {
		const msg = `Auth event kind ${eventHeader.kind} does not match this endpoint (expected ${expectedKind})`;
		logger.debug(`uploadMedia - ${msg} | ${reqInfo.ip}`);
		res.setHeader("X-Reason", msg);
		return res.status(401).send({ status: MediaStatus[1], message: msg });
	}

	const pubkey = eventHeader.pubkey;

	// Public uploads logic
	if (await hasAccount(pubkey) == false){
		if (getConfig(req.hostname, ["media", "allowPublicUploads"]) == false) {
			logger.info(`uploadMedia - public uploads not allowed | `, reqInfo.ip);
			if(version != "v2"){return res.status(401).send({"result": false, "description" : "public uploads not allowed"});}

			const result: ResultMessagev2 = {
				status: MediaStatus[1],
				message: "public uploads not allowed",
			};
			res.setHeader("X-Reason", "public uploads not allowed");
			return res.status(403).send(result);
		}
		logger.info(`uploadMedia - pubkey not registered, uploading as guest | `, reqInfo.ip);
	}

	logger.debug(`uploadMedia - pubkey: ${pubkey} | `, reqInfo.ip);

	// getUploadType. If not defined, default is "media"
	// Avatars and banners are NIP-96 only: their hash isn't the one of the bytes, Blossom needs that.
	const uploadType : string = mode != "blossom" && pubkey != getConfig(req.hostname, ["server", "pubkey"]) ? getUploadType(req) : "media";
	logger.debug(`uploadMedia - uploadtype: ${uploadType} | `, reqInfo.ip);

	// Uploaded file
	let file: Express.Multer.File | null = null;

	// Mirror file (Blossom BUD-04 /mirror with a JSON url, BUD-13 POST /<sha256> with a list of sources)
	if (isMirror) {
		let sources: string[] = [];
		if (isPathMirror) {
			const parsed = parseMirrorSources(req.body, pathHash);
			if (parsed.status == "error") {
				logger.debug(`uploadMedia - ${parsed.code} - ${parsed.message}`, "|", reqInfo.ip);
				res.setHeader("X-Reason", parsed.message);
				return res.status(parsed.code).send({status: MediaStatus[1], message: parsed.message});
			}
			// `as` hints only resolve through server lists this relay already holds (resolveAuthorSources).
			sources = [...new Set([...parsed.urls, ...(await resolveAuthorSources(parsed.authors))])];
		} else {
			const url = typeof req.body?.url == "string" ? req.body.url.trim() : "";
			let valid = false;
			try { valid = ["http:", "https:"].includes(new URL(url).protocol); } catch { valid = false; }
			if (!valid) {
				logger.debug(`uploadMedia - 400 Bad request - Invalid mirror url`, "|", reqInfo.ip);
				if(version != "v2"){return res.status(400).send({"result": false, "description" : "Invalid URL"});}
				res.setHeader("X-Reason", "Invalid url");
				return res.status(400).send({status: MediaStatus[1], message: "Invalid url"});
			}
			sources = [url];
		}

		if (sources.length == 0) {
			res.setHeader("X-Reason", "No source could be resolved");
			return res.status(502).send({status: MediaStatus[1], message: "No source could be resolved"});
		}

		// Sources are tried in order until one gives the right bytes. A private target is a 400,
		// and an IP infraction only if the url names the address: a domain that leads to one is
		// usually somebody's home server, and three of those banned them for good. An oversized blob a 413, the rest is the origin's fault.
		const maxBytes = getConfig(req.hostname, ["media", "maxMBfilesize"]) * 1024 * 1024;
		// One deadline for the whole mirror, every source and redirect included.
		const deadline = AbortSignal.timeout(MIRROR_DEADLINE_MS);
		let hashMismatch = false;
		for (const source of sources) {
			if (deadline.aborted) break;
			const fetched = await mirrorFile(source, maxBytes, deadline);
			if (fetched.status == "refused") {
				logger.debug(`uploadMedia - ${fetched.probe ? "SSRF attempt on mirror" : "Mirror source on a private network"}: ${source}`, "|", reqInfo.ip);
				if (fetched.probe) await addIpInfraction(reqInfo.ip, `SSRF attempt on mirror: ${source}`);
				res.setHeader("X-Reason", fetched.message);
				if(version != "v2"){return res.status(400).send({"result": false, "description" : fetched.message});}
				return res.status(400).send({status: MediaStatus[1], message: fetched.message});
			}
			if (fetched.status == "invalid") {
				res.setHeader("X-Reason", fetched.message);
				return res.status(400).send({status: MediaStatus[1], message: fetched.message});
			}
			if (fetched.status == "too_large") {
				res.setHeader("X-Reason", fetched.message);
				return res.status(413).send({status: MediaStatus[1], message: fetched.message});
			}
			if (fetched.status != "success") continue;

			// BUD-13: only bytes that hash to the path are kept; another source may have them.
			if (isPathMirror && crypto.createHash("sha256").update(fetched.file.buffer).digest("hex") != pathHash) {
				hashMismatch = true;
				continue;
			}
			file = fetched.file;
			break;
		}

		if (!file) {
			const code = hashMismatch ? 409 : 502;
			const reason = hashMismatch ? "Blob hash mismatch" : deadline.aborted ? "Mirror timed out" : "Mirror target unreachable";
			res.setHeader("X-Reason", reason);
			if(version != "v2" && !isPathMirror){return res.status(code).send({"result": false, "description" : reason});}
			return res.status(code).send({status: MediaStatus[1], message: reason});
		}

		// Mirror auth check happens before download, so the x-tag binding has
		// to be re-verified now against the actual blob bytes (BUD-04: 409).
		try {
			const raw = getNostrToken(req.headers.authorization);
			if (raw) {
				const ev: Event = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
				const xTags = ev.tags.filter(t => t[0] === "x").map(t => t[1]);
				const dlHash = crypto.createHash("sha256").update(file.buffer).digest("hex");
				if (!xTags.includes(dlHash)) {
					res.setHeader("X-Reason", "Blob hash mismatch");
					return res.status(409).send({status: MediaStatus[1], message: "Blob hash mismatch"});
				}
			}
		} catch { /* malformed header was already rejected by parseAuthHeader earlier */ }

		// "Bring your files" signs dozens at once and must not spend the balance: the price goes by
		// the real size, whatever the other server's list said. Refused before any row exists.
		if (req.headers["x-upload-free"] == "1") {
			const sats = calculateSatoshi(req.hostname, "normal", file.size, 0, maxBytes, getConfig(req.hostname, ["payments", "satoshi", "mediaMaxSatoshi"]));
			if (sats > 0) {
				res.setHeader("X-Reason", `This file costs ${sats} sats`);
				return res.status(402).send({status: MediaStatus[1], message: `This file costs ${sats} sats`});
			}
		}

		req.files = [file];
	}

	// BUD-13: the blob must hash to the path. Nothing is stored on a mismatch.
	if (pathHash != "") {
		const uploaded = Array.isArray(req.files) && req.files.length > 0 ? req.files[0] : null;
		const bodyHash = !uploaded ? "" : uploaded === rawFile && rawBodyHash != "" ? rawBodyHash : crypto.createHash("sha256").update(uploaded.buffer).digest("hex");
		if (uploaded && bodyHash != pathHash) {
			res.setHeader("X-Reason", "Blob hash mismatch");
			return res.status(409).send({status: MediaStatus[1], message: "Blob hash mismatch"});
		}
	}

	if (Array.isArray(req.files) && req.files.length > 0) {file = req.files[0];}
	if (!file || file.buffer.length == 0) {
		logger.debug(`uploadMedia - 400 Bad request - Empty file`, "|", reqInfo.ip);
		if(version != "v2"){return res.status(400).send({"result": false, "description" : "Empty file"});}

		const result: ResultMessagev2 = {
			status: MediaStatus[1],
			message: "Empty file"
		};
		res.setHeader("X-Reason", "Empty file");
		return res.status(400).send(result);
	}

	// Filedata
	const filedata: FileData = {
		filename: "",
		fileid: "",
		filesize: file.size,
		pubkey: pubkey,
		width: getConfig(req.hostname, ["media", "transform", "media", "undefined", "width"]),
		height: getConfig(req.hostname, ["media", "transform", "media", "undefined", "height"]),
		media_type: uploadType,
		originalmime: "",
		mimetype: "",
		outputoptions: "",
		originalhash: "",
		hash: "",
		url: "",
		magnet: "",
		blurhash: "",
		status: "",
		description: "File uploaded successfully",
		processing_url:"",
		conversionInputPath: "",
		conversionOutputPath: "",
		date: Math.floor(Date.now() / 1000),
		no_transform: false,
		newFileDimensions: "",
		transaction_id: "",
		payment_request: "",
		visibility: 1,
		// Nothing arrives flagged: nsfw is a moderation decision taken later.
		nsfw: 0,
		tenant: req.hostname,
	};

	// Temp files of this upload. Removed on every exit that doesn't hand them to the processing queue.
	const dropTmpFiles = async () => {
		for (const tmp of [filedata.conversionInputPath, filedata.conversionOutputPath]) {
			if (tmp != "" && fs.existsSync(tmp)) await deleteLocalFile(tmp);
		}
	};

	// File mime type. If not allowed reject the upload.
	filedata.originalmime = await getFileMimeType(file);
	if (filedata.originalmime == "") {
		noteRefusal("uploads of a file type that is not allowed", reqInfo.ip);
		logger.debug(`uploadMedia - 415 Unsupported Media Type - file type not detected or not allowed: ${file.mimetype}`, "|", reqInfo.ip);
		if(version != "v2"){return res.status(400).send({"result": false, "description" : "file type not detected or not allowed"});}

		const result: ResultMessagev2 = {
			status: MediaStatus[1],
			message: `file type not detected or not allowed, mime: ${file.mimetype}`,
		};
		res.setHeader("X-Reason", `file type not detected or not allowed, mime: ${file.mimetype}`);
		return res.status(415).send(result);
	}
	logger.debug(`uploadMedia - mime: ${filedata.originalmime} | `, reqInfo.ip);

	// No transform option
	filedata.no_transform = getConfig(req.hostname, ["media", "transform", "enabled"]) == false
	? true
	: parseBoolean(req.body?.no_transform);

	// BUD-02 /upload and BUD-04 /mirror MUST not modify the blob: only PUT /media converts.
	if (mode === "blossom" && uploadEndpoint != "media") filedata.no_transform = true;
	if (!filedata.originalmime.startsWith("image") && !filedata.originalmime.startsWith("video")) filedata.no_transform = true;

	// Not accepting "avatar" or "banner" uploads with no_transform option
	if (filedata.media_type != "media" && filedata.no_transform == true){
		logger.debug(`uploadMedia - 400 Bad request - no_transform not allowed for this media type`, "|", reqInfo.ip);
		const result: ResultMessagev2 = {
			status: MediaStatus[1],
			message: "no_transform not allowed for this media type",
		};
		res.setHeader("X-Reason", "no_transform not allowed for this media type");
		return res.status(400).send(result);
	}


	// Uploaded file SHA256 hash and filename
	filedata.originalhash = filedata.media_type == "media" && file === rawFile && rawBodyHash != "" ? rawBodyHash : await generatefileHashfrombuffer(file, filedata.media_type);
	filedata.hash = filedata.originalhash; // At this point, hash is the same as original hash
	filedata.filename = `${filedata.originalhash}.${filedata.no_transform ? await getExtension(filedata.originalmime) : await getExtension(filedata.originalmime,true)}`;

	logger.debug(`uploadMedia - hash: ${filedata.originalhash} | `, reqInfo.ip);
	logger.debug(`uploadMedia - filename: ${filedata.filename} | `, reqInfo.ip);
	logger.debug(`uploadMedia - no_transform: ${filedata.no_transform} | `, reqInfo.ip);

	// A ban is recorded per row id, so re-uploading the same blob used to create a fresh
	// unbanned row and serve the content again under the very same URL. Reject by hash,
	// the check headUpload already does on the BUD-06 pre-flight.
	if (await isEntityBanned(filedata.originalhash, "mediafiles")) {
		logger.debug(`uploadMedia - 403 Forbidden - SHA-256 hash banned: ${filedata.originalhash}`, "|", reqInfo.ip);

		// A banned hash coming back through the door is intent, not an accident.
		// Leave a record of who tried it before the request is dropped.
		const bannedRows = await dbMultiSelect(["id"], "mediafiles", "original_hash = ?", [filedata.originalhash], true);
		await logAuditEvent({
			eventtype: "banned_hash_reupload",
			origintable: "mediafiles",
			originid: bannedRows.length > 0 ? bannedRows[0].id : "0",
			actor: filedata.pubkey,
			source: "user",
			tenant: req.hostname,
			pubkey: filedata.pubkey,
			ip: reqInfo.ip,
			filehash: filedata.originalhash,
			action: "upload rejected with 403",
			reason: "Upload attempt of a banned SHA-256 hash",
			details: {endpoint: req.originalUrl || req.path, mediatype: filedata.media_type, mime: filedata.originalmime, filesize: filedata.filesize},
		});

		if(version != "v2"){return res.status(403).send({"result": false, "description" : "SHA-256 hash banned"});}

		const bannedResult: ResultMessagev2 = {
			status: MediaStatus[1],
			message: `SHA-256 hash banned`,
		};
		res.setHeader("X-Reason", "SHA-256 hash banned");
		return res.status(403).send(bannedResult);
	}

	// Hidden files stay hidden: a new row for the same bytes would serve them again.
	if (await isBlobHidden(filedata.originalhash)) {
		logger.debug(`uploadMedia - 403 Forbidden - Same bytes as a hidden file: ${filedata.originalhash}`, "|", reqInfo.ip);
		if(version != "v2"){return res.status(403).send({"result": false, "description" : HIDDEN_REASON});}
		res.setHeader("X-Reason", HIDDEN_REASON);
		return res.status(403).send({status: MediaStatus[1], message: HIDDEN_REASON});
	}

	// Default return status
	res.status(200);

	// Plugins: the owner's own checks. The first that refuses says why.
	const uploadFacts = {pubkey: filedata.pubkey, ip: reqInfo.ip, filename: filedata.filename, mime: filedata.originalmime, size: Number(filedata.filesize), hash: filedata.originalhash};
	const verdict = await askPlugins("upload.before", req.hostname, uploadFacts);
	if (!verdict.allowed) {
		// A plugin that failed is the server's trouble, not the uploader's.
		const code = verdict.failed ? 503 : 403;
		logger.info(`uploadMedia - ${code} - Refused by a plugin: ${verdict.reason}`, "|", reqInfo.ip);
		res.setHeader("X-Reason", headerText(asSentence(verdict.reason)));
		return res.status(code).send({"status": "error", "message": asSentence(verdict.reason)});
	}

	if (isMediaQueueFull(filedata, reqInfo.ip)) {
		logger.warn(`uploadMedia - 503 - Too many videos waiting to be converted`, "|", reqInfo.ip);
		res.setHeader("Retry-After", "120");
		res.setHeader("X-Reason", "Too many videos are being converted, try again in a few minutes");
		return res.status(503).send({"status": "error", "message": "Too many videos are being converted, try again in a few minutes"});
	}

	// Standard media conversions
	standardMediaConversion(filedata, file);
	
	// Status
	if (version == "v1"){filedata.status = JSON.parse(JSON.stringify(UploadStatus[0]));}
	if (version == "v2"){filedata.status = JSON.parse(JSON.stringify(MediaStatus[0]));}

	let processFile = true;
	let insertfiledb = true;
	let makeBlurhash = true;
	// A file this key already has takes no more storage: sending it again always works.
	let countsForQuota = true;
	// Inactive row an earlier failed upload of this file left.
	let failedRow = "";
	// Row of this hash whose stored file has other bytes.
	let brokenRow = "";
	// 201 only when the bytes are new to the server (BUD-02 / BUD-13), whoever uploaded them before.
	let isNewBlob = true;
	// Stored already by this same key, and for free: it stays free.
	let isOwnFree = false;
	// Stored file of another uploader this upload is recorded against (server-wide dedup).
	let sharedFile: any = null;

	// The same upload sent twice at once takes turns from here until its row exists.
	locks.push(await acquireLock(`hash:${filedata.originalhash}`));

	// The untouched file and its converted version never share a stored name.
	filedata.filename = await getUploadName(filedata.filename, !filedata.no_transform, file.size);

	// Check if the blob is already on the server, uploaded by anyone. Untransformed uploads
	// match any row serving the same bytes; transformed ones the same conversion of the
	// same input. The uploader's own row comes first.
	const sameFiles = await dbMultiSelect(
										["id", "pubkey", "hash", "original_hash", "magnet", "blurhash", "filename", "mimetype", "filesize", "dimensions", "date", "transactionid", "localPath", "active", "held", "checked", "status"],
										"mediafiles ", 
										"(original_hash = ? or hash = ?) ORDER BY (pubkey = ?) DESC, id DESC",
										[filedata.originalhash, filedata.originalhash, pubkey],
										false,
										`LIMIT ${BLOB_ROWS_LIMIT}`);

	if (sameFiles && sameFiles.length != 0) {
	
		// Rows holding these same stored bytes. The uploader's own comes first; among other
		// uploaders' rows a servable one (active, not held for review, not waiting for payment).
		const candidates = sameFiles.filter(f => filedata.no_transform == true ? f.hash == filedata.originalhash : f.filename == filedata.filename && f.hash != filedata.originalhash);
		let dbFile = candidates.find(f => f.pubkey == pubkey) || null;
		for (const f of candidates) {
			if (dbFile) break;
			if (f.active == "1" && !(f.held == "1" && f.checked != "1") && !(await isRowUnpaid(f, req.hostname))) dbFile = f;
		}
		if (!dbFile && candidates.length > 0) dbFile = candidates[0];

		// A banned file is banned for everybody, as in GET (resolveBlob). Bans go by upload hash: the
		// converted bytes of a banned file, uploaded as a blob of their own, would otherwise come
		// back attached to the banned file.
		if (await isFileBanned(sameFiles)) {
			logger.debug(`uploadMedia - 403 Forbidden - Same bytes as a banned file: ${filedata.originalhash}`, "|", reqInfo.ip);
			if(version != "v2"){return res.status(403).send({"result": false, "description" : "SHA-256 hash banned"});}
			res.setHeader("X-Reason", "SHA-256 hash banned");
			return res.status(403).send({status: MediaStatus[1], message: "SHA-256 hash banned"});
		}

		if (dbFile) {
			// Until this uploader's row exists, the last owner of the file can't delete it.
			locks.push(await acquireLock(`name:${dbFile.filename}`));
			const storedPath = await getFilePath(dbFile.filename);
			if (storedPath == "") {
				logger.warn(`uploadMedia - File already in database but not found on storage server, processing as new file`, "|", reqInfo.ip);
				dbFile = dbFile.pubkey == pubkey ? dbFile : null;
			} else if (filedata.no_transform && !await hasSize(storedPath, file.size)) {
				// The row says these bytes, the disk has others: a converted version stored
				// first under the same name (before pickStoredName). This upload gets its own row and name.
				logger.warn(`uploadMedia - Stored file is not the one its row describes, processing as new file: ${dbFile.filename}`, "|", reqInfo.ip);
				brokenRow = dbFile.id;
				dbFile = null;
			} else {
				isNewBlob = false;
			}
		}

		if (dbFile) {
			logger.debug(`uploadMedia - File already in database, returning existing URL`);
			if (version == "v1"){filedata.status = JSON.parse(JSON.stringify(UploadStatus[2]));}
			if (version == "v2"){filedata.status = JSON.parse(JSON.stringify(MediaStatus[0]));}
			filedata.fileid = dbFile.id;
			filedata.filename = dbFile.filename;
			filedata.hash = dbFile.hash || filedata.originalhash;
			filedata.magnet = dbFile.magnet;
			filedata.blurhash = dbFile.blurhash;
			filedata.originalmime = dbFile.mimetype ? dbFile.mimetype : filedata.originalmime;
			// Cached row: stored mimetype already reflects any transform.
			filedata.mimetype = dbFile.mimetype || filedata.originalmime;
			filedata.filesize = +dbFile.filesize;
			// Old rows have no dimensions.
			const [dbWidth, dbHeight] = String(dbFile.dimensions || "").split("x");
			filedata.width = Number(dbWidth) || 0;
			filedata.height = Number(dbHeight) || 0;
			filedata.description = "File exist in database, returning existing URL";
			filedata.date = dbFile.date? Math.floor(dbFile.date / 1000) : Math.floor(Date.now() / 1000);

			// If the recieved file has a transaction_id and the DB file doesn't have a transaction_id, we update the DB file with the recieved transaction_id
			if (filedata.transaction_id != "" && dbFile.transactionid == null) {
				const updateResult = await dbUpdate("mediafiles", {"transactionid": filedata.transaction_id},["id"], [filedata.fileid]);
				const accountIdResult = await updateAccountId(req.hostname,pubkey, Number(filedata.transaction_id));
				if (!updateResult || !accountIdResult) {
					logger.error(`uploadMedia - Error updating transactionid for file ${filedata.fileid}`, "|", reqInfo.ip);
					const result: ResultMessagev2 = {
						status: MediaStatus[1],
						message: "Error updating transactionid for file " + filedata.fileid,
					};
					res.setHeader("X-Reason", "Internal server error");
					return res.status(500).send(result);
				}
				dbFile.transactionid = filedata.transaction_id;
			}
			filedata.transaction_id = dbFile.transactionid;
			
			if (isNewBlob && dbFile.active != "1") failedRow = dbFile.id;

			processFile = isNewBlob;
			insertfiledb = false;
			countsForQuota = dbFile.pubkey != pubkey || UNSTORED_STATUS.includes(dbFile.status);
			isOwnFree = !countsForQuota && !isNewBlob && !hasInvoice(dbFile.transactionid);
			makeBlurhash = false;

			// Stored by someone else: record this uploader's own row so it shows in
			// their /list and they can delete it. The bytes are not stored twice.
			if (dbFile.pubkey != pubkey) {
				sharedFile = dbFile;
				insertfiledb = true;
				filedata.fileid = "";
				filedata.transaction_id = "";
			}
		}
	}

	// Storage quota (media.quota): with the received size, or the stored one of a shared file.
	let releaseQuota: () => void = () => undefined;
	if (countsForQuota) {
		const quota = await reserveUploadQuota(pubkey, processFile ? file.size : filedata.filesize, req.hostname);
		if (quota.refusal) {
			logger.info(`uploadMedia - 413 Storage quota exceeded | ${pubkey}`, "|", reqInfo.ip);
			res.setHeader("X-Reason", quota.refusal);
			if(version != "v2"){return res.status(413).send({"result": false, "description" : quota.refusal});}
			return res.status(413).send({status: MediaStatus[1], message: quota.refusal});
		}
		releaseQuota = quota.release;
		locks.push(releaseQuota);
	}

	// This one tries again.
	if (failedRow != "") await dbUpdate("mediafiles", {"active": "1"}, ["id", "status"], [failedRow, "error"]);

	// After the dedup above, which may have switched to the stored filename. Blossom
	// descriptors rebuild it from the final hash (prepareBlobDescriptor).
	filedata.url = (eventHeader.kind == BUDKinds.BUD11_auth || req.method == "PUT") ? getFileUrl(filedata.filename, undefined, req.hostname) : getFileUrl(filedata.filename, pubkey, req.hostname);

	// Write temp file to disk (for ffmpeg and blurhash)
	if (processFile){
		filedata.conversionInputPath = await saveTmpFile(filedata.filename, file.buffer);
		// The queue works from the temp file: holding the body too kept N queued
		// uploads x maxMBfilesize off-heap, where --max-old-space-size doesn't reach.
		if (filedata.conversionInputPath != "") {
			file.buffer = Buffer.alloc(0);
			(file as { stream?: unknown }).stream = undefined;
		}
		if (filedata.conversionInputPath == "") {
			if(version != "v2"){return res.status(500).send({"result": false, "description" : "Internal server error."});}
			const result: ResultMessagev2 = {
				status: MediaStatus[1],
				message: "Internal server error.",
			};
			res.setHeader("X-Reason", "Internal server error");
			return res.status(500).send(result);
		}

		// generate blurhash
		if (makeBlurhash) {
			if (filedata.originalmime.toString().startsWith("image")){
				logger.debug(`uploadMedia - originalmime: ${filedata.originalmime.toString()} | `, reqInfo.ip);
				// The whole picture is opened: a few big ones at once left no thread to read files with.
				const opened = await blurhashSlots.acquire(60 * 1000);
				try { filedata.blurhash = opened ? await generateBlurhash(filedata.conversionInputPath) : ""; }
				finally { if (opened) blurhashSlots.release(); }

				if (filedata.blurhash == "") {
					await dropTmpFiles();
					if(version != "v2"){return res.status(500).send({"result": false, "description" : "File could not be processed"});}

					const result: ResultMessagev2 = {
						status: MediaStatus[1],
						message: "File could not be processed",
					};
					logger.info(`uploadMedia - File blurhash could not be generated`, "|", reqInfo.ip);
					res.setHeader("X-Reason", "Internal server error");
					return res.status(500).send(result);
				}
			}
		}

		// Media dimensions
		const dimensions = await getMediaDimensions(filedata.conversionInputPath, filedata);
		dimensions? filedata.width = dimensions.width : 640;
		dimensions? filedata.height = dimensions.height : 480;
		dimensions? filedata.newFileDimensions = dimensions.width + "x" + dimensions.height : "640x480";
	}

	// Add file to mediafiles table
	if (insertfiledb) {
		const createdate = getNewDate();
		// Guests coming through Tor can upload, but the file waits for moderation
		// before anyone can fetch it: Tor stays open, instant anonymous hosting doesn't.
		const held = (await hasAccount(filedata.pubkey)) == false && isTorExit(String(reqInfo.ip || "").split(",")[0].trim()) ? 1 : 0;
		if (held) logger.info(`uploadMedia - Guest upload through a Tor exit, held for review: ${filedata.originalhash}`, "|", reqInfo.ip);
		// The room kept for this upload goes as its row starts to count, not before nor after.
		const unlockQuota = await acquireLock(`quota:${pubkey}`);
		const insertResult = await dbInsert(
			"mediafiles", 
			["pubkey", "filename", "mimetype", "original_hash", "hash", "status", "active", "visibility", "date", "ip_address", "magnet", "blurhash", "filesize", "comments", "type", "dimensions", "transactionid", "held"],
			[filedata.pubkey, 
			filedata.filename,
			filedata.originalmime,
			filedata.originalhash,
			// Not known until it is converted. Never the upload hash, which other bytes have.
			processFile && !filedata.no_transform ? "" : filedata.hash,
			filedata.status,
			1,
			1,
			createdate,
			reqInfo.ip,
			filedata.magnet,
			filedata.blurhash,
			filedata.filesize,
			"",
			filedata.media_type,
			filedata.width != 0? filedata.width + "x" + filedata.height : 0,
			filedata.transaction_id ? filedata.transaction_id : 0,
			held]).finally(() => { releaseQuota(); unlockQuota(); });

		filedata.fileid = insertResult.toString();
		if (insertResult == 0) {
			logger.error(`uploadMedia - Error inserting file to database`, "|", reqInfo.ip);
			await dropTmpFiles();
			if(version != "v2"){return res.status(500).send({"result": false, "description" : "Error inserting file to database"});}
			const result: ResultMessagev2 = {
				status: MediaStatus[1],
				message: "Error inserting file to database",
			};
			res.setHeader("X-Reason", "Internal server error");
			return res.status(500).send(result);
		}

		// Start of the trail for this file. A repeated upload of a file already in
		// the database doesn't reach this branch, and rightly so: nothing new was
		// stored, so there is no state change to record.
		await logAuditEvent({
			eventtype: "uploaded",
			origintable: "mediafiles",
			originid: filedata.fileid,
			actor: filedata.pubkey,
			source: "user",
			tenant: req.hostname,
			pubkey: filedata.pubkey,
			ip: reqInfo.ip,
			filehash: filedata.originalhash,
			details: {filename: filedata.filename, mime: filedata.originalmime, filesize: filedata.filesize, mediatype: filedata.media_type, no_transform: filedata.no_transform, endpoint: req.originalUrl || req.path,
				// The page a browser upload came from. Abuse campaigns upload from a web
				// page with throwaway keys and no Referer; Origin is what names the site.
				origin: String(req.headers.origin || "").slice(0, 200), userAgent: String(req.headers["user-agent"] || "").slice(0, 200)},
		});

		// Same bytes as another uploader's file: the new row points at the stored file
		// and goes through moderation like any other upload.
		if (sharedFile) {
			if (sharedFile.localPath) await dbUpdate("mediafiles", {"localPath": sharedFile.localPath}, ["id"], [filedata.fileid]);
			moderateFile("mediafiles", filedata.fileid, filedata.tenant);
		}

		// Update accountid in ledger and transactions tables.
		if (filedata.transaction_id != "") {
			const result = await updateAccountId(req.hostname, pubkey, Number(filedata.transaction_id));
			if (result == false) {
				logger.error(`uploadMedia - Error updating transactionid for file`, filedata.fileid, "|", reqInfo.ip);
				await dropTmpFiles();
				res.setHeader("X-Reason", "Internal server error");
				return res.status(500).send({"status": "error", "message": "Error updating transactionid for file"});
			}
		}
	}

	// The row is there: deletes and other uploads of this file can go on, and the queue needs the name.
	locks.splice(0).filter(release => release != releaseQuota).forEach(release => release());
	locks.push(releaseQuota);

	// Payment engine
	if (!isOwnFree && isModuleEnabled("payments", req.hostname)) {

		// Get preimage from header (BUD-07 proof). A malformed value is rejected below.
		const lightningHeader = req.headers["x-lightning"]?.toString();
		const preimage = lightningHeader && /^[0-9a-fA-F]{64}$/.test(lightningHeader.trim()) ? lightningHeader.trim().toLowerCase() : undefined;

		// Find transaction_id from mediafiles table
		// Only this uploader's rows: another uploader's invoice for the same bytes is not theirs.
		filedata.transaction_id = (await dbMultiSelect(["transactionid"], "mediafiles", filedata.no_transform ? "hash = ? and pubkey = ?" : "original_hash = ? and pubkey = ?", [filedata.no_transform ? filedata.hash : filedata.originalhash, filedata.pubkey], true))[0]?.transactionid || "";

		const price: [number, number, number] = [
			filedata.no_transform ? Number(filedata.filesize) : Number(filedata.filesize) / 3,
			getConfig(req.hostname, ["media", "maxMBfilesize"]) * 1024 * 1024,
			getConfig(req.hostname, ["payments", "satoshi", "mediaMaxSatoshi"]),
		];

		// If not exist, the invoice HEAD /upload gave for this file, when the proof is for that one
		if (!hasInvoice(filedata.transaction_id) && preimage != undefined) {
			const claimed = await claimTransaction(await hashString(preimage, "preimage"), uploadReference(filedata.originalhash, filedata.pubkey), "mediafiles", filedata.fileid, ...price);
			filedata.transaction_id = claimed ? claimed.toString() : "";
		}
		// The proof got lost, but it is paid.
		if (!hasInvoice(filedata.transaction_id)) {
			const paid = await claimPaidQuote(uploadReference(filedata.originalhash, filedata.pubkey), "mediafiles", filedata.fileid, ...price);
			if (paid) filedata.transaction_id = paid.toString();
		}

		// If we have a transaction_id, we update the mediafiles table with the transaction_id and update the transaction table with the mediafiles id
		if (filedata.transaction_id != "") {
			await dbUpdate("mediafiles", {"transactionid" : filedata.transaction_id}, ["id"], [filedata.fileid]);
			await dbUpdate("transactions", {"comments": "Invoice for: mediafiles:" + filedata.fileid}, ["id"], [filedata.transaction_id]);
		}

		const transaction = await checkTransaction(
									filedata.tenant,
									filedata.transaction_id,
									filedata.fileid,
									"mediafiles",
									price[0],
									0,
									price[1],
									price[2],
									filedata.pubkey
									);

		// It has a price and the wallet gave no invoice. Without unpaid uploads there is nothing to
		// do but try later; with them, the file is stored for free.
		if (transaction.transactionid == 0 && transaction.satoshi > 0) {
			logger.warn(`uploadMedia - No invoice for file ${filedata.fileid} (${transaction.satoshi} sats), the wallet did not give one`, "|", reqInfo.ip);
			if (getConfig(req.hostname, ["payments", "allowUnpaidUploads"]) == false) {
				await dropTmpFiles();
				if (processFile) await dbUpdate("mediafiles", {"status": "unpaid"}, ["id"], [filedata.fileid]);
				res.setHeader("Retry-After", "60");
				res.setHeader("X-Reason", "Payments are not available right now, try again later");
				return res.status(503).send({"status": "error", "message": "Payments are not available right now, try again later"});
			}
		}

		// If we have a preimage, compare the paymenthash with the transaction paymenthash and update the invoice status.
		// BUD-07: a proof that can't be accepted gets a 400 with X-Reason, not another 402.
		if (transaction.transactionid > 0) filedata.transaction_id = transaction.transactionid.toString();
		if (transaction.isPaid == false) {
			const lightningProof = await checkLightningProof(req.hostname, lightningHeader, transaction.transactionid.toString());
			if (lightningProof.status == "valid") transaction.isPaid = true;
			if (lightningProof.status == "invalid") {
				logger.info(`uploadMedia - 400 Bad request - ${lightningProof.reason}`, "|", reqInfo.ip);
				await dropTmpFiles();
				res.setHeader("X-Reason", lightningProof.reason);
				return res.status(400).send({"status": "error", "message": lightningProof.reason});
			}
		}

		// If the file is not paid, we add the payment request to the response headers
		if (transaction.isPaid == false){
			filedata.payment_request = transaction.paymentRequest;
			res.status(402);
			res.setHeader("X-Lightning", transaction.paymentRequest);
			res.setHeader("X-Lightning-amount", transaction.satoshi);
			res.setHeader("X-Reason", `Invoice (${transaction.satoshi}) for hash: ${filedata.originalhash}`);
		}

		// If the file is not paid, and we don't allow upaid uploads, we return an error message and a 402 status code with the payment request.
		// The row stays: the invoice is bound to it (transactions.comments) and the paid retry of the
		// same upload finds it, stores the file and answers 201. The temp file goes, the retry resends the body.
		if (getConfig(req.hostname, ["payments", "allowUnpaidUploads"]) == false && transaction.isPaid == false) {
			logger.info(`uploadMedia - 402 Payment required - Payment required`, "|", reqInfo.ip);
			await dropTmpFiles();
			// Nothing stored for this row yet: it doesn't count for the quota until it is.
			if (processFile) await dbUpdate("mediafiles", {"status": "unpaid"}, ["id"], [filedata.fileid]);
			return res.send({"status": "error", "message": "Payment required"});
		}
	}

	if (processFile){

		// While only a converted version existed, the hash of the upload led to it. Now it has
		// its own bytes, and the copies of the other cached under that hash have to go.
		const replaced = filedata.no_transform ? sameFiles.filter(f => f.id == brokenRow || (f.original_hash == filedata.originalhash && f.hash && f.hash != filedata.originalhash)) : [];
		const dropReplaced = () => {
			if (replaced.length > 0) void purgeServedFiles([...replaced, { filename: filedata.filename, hash: filedata.originalhash, original_hash: filedata.originalhash, pubkey: pubkey, mimetype: filedata.originalmime }]);
		};

		// From here a poll of the status answers "processing", also while the job waits in the queue.
		await dbUpdate("mediafiles", {"status": "processing", "percentage": "0"}, ["id"], [filedata.fileid]);
		releaseQuota();

		const t: MediaJob = {req, filedata};
		const mediaQueue = getMediaQueue(filedata);
		logger.info(`uploadMedia - ${mediaQueue.length() + 1} items in media processing queue`);

		// BUD-05 answers with the descriptor of the converted file: await the worker, unless
		// the client asked for a deferred answer. NIP-96 keeps its async processing_url contract.
		if (mode === "blossom") {
			const failed: ResultMessagev2 = { status: MediaStatus[1], message: "Media could not be processed" };
			// Nothing was stored: drop what this request left behind, the row included
			// when it created it, so the blob doesn't look half uploaded (BUD-05: 4xx/5xx on failure).
			const undo = async (err: unknown): Promise<void> => {
				logger.error(`uploadMedia - Error processing Blossom upload: ${err}`, "|", reqInfo.ip);
				await dropTmpFiles();
				if (insertfiledb && hasInvoice(filedata.transaction_id)) await returnToQuote(Number(filedata.transaction_id), uploadReference(filedata.originalhash, filedata.pubkey));
				if (insertfiledb && filedata.fileid != "") await dbDelete("mediafiles", ["id", "status"], [filedata.fileid, "error"]);
			};

			// An accepted unpaid upload answers 402 with its invoice, and that can't wait.
			if (!filedata.no_transform && res.statusCode != 402 && wantsDeferred(req)) {
				const job = await openUploadJob(filedata.fileid);
				mediaQueue.push(t).then(async () => {
					dropReplaced();
					await closeUploadJob(job, filedata.fileid, isNewBlob ? 201 : 200, await prepareBlobDescriptor(filedata));
				}, async (err) => {
					await undo(err);
					await closeUploadJob(job, filedata.fileid, 422, failed);
				}).catch((err) => {
					logger.error(`uploadMedia - Error closing a deferred upload: ${err}`, "|", reqInfo.ip);
				});
				res.setHeader("Preference-Applied", "respond-async");
				res.setHeader("Location", `/processing/${job}`);
				res.setHeader("Retry-After", "1");
				return res.status(202).send({ status: MediaStatus[2], message: "The file is being processed", percentage: 0 });
			}

			try {
				await mediaQueue.push(t);
				dropReplaced();
			} catch (err) {
				await undo(err);
				res.setHeader("X-Reason", failed.message);
				return res.status(422).send(failed);
			}
		} else {
			filedata.description = "File enqueued for processing";
			filedata.processing_url = filedata.no_transform == true ? "" : `${getMediaUrl("NIP96", req.hostname)}/${filedata.fileid}`;
			res.status(202);
			mediaQueue.push(t).then(dropReplaced).catch((err) => {
				logger.error(`uploadMedia - Error processing upload: ${err}`, "|", reqInfo.ip);
			});
		}
	}

	logger.info(`uploadMedia - File uploaded successfully: ${filedata.filename}`, "|", reqInfo.ip);
	tellPlugins("upload.after", req.hostname, {...uploadFacts, filename: filedata.filename, url: filedata.url});

	//v0 and v1 compatibility
	if (version != "v2"){
		const returnmessage : LegacyMediaReturnMessage = await prepareLegacMediaEvent(filedata);
		return res.json(returnmessage);
	}

	// Blossom response
	if (mode === "blossom") {
		const returnmessage: BlobDescriptor = await prepareBlobDescriptor(filedata);
		// BUD-02 / BUD-13: 201 when the blob is new to the server, 200 when it was already stored.
		// An unpaid upload accepted anyway (allowUnpaidUploads) keeps its 402 and invoice headers.
		if (res.statusCode != 402) res.status(isNewBlob ? 201 : 200);
		return res.json(returnmessage);
	}

	// NIP96 compatibility and fallback
	const returnmessage : NIP96_event = await PrepareNIP96_event(filedata);
	return res.json(returnmessage);

};

// Whether a stored file has that size. Remote storage can't tell, and is taken as good.
const hasSize = async (storedPath: string, size: number): Promise<boolean> => {
	if (getConfig(null, ["storage", "type"]) != "local") return true;
	return await fs.promises.stat(storedPath).then(stat => stat.size == size, () => false);
};

// Longest name served: a hash, the .c or .o of pickStoredName and an extension.
const MAX_NAME_LENGTH = 82;

const getMedia = async (req: Request, res: Response, version:string) => {

	// Get media by URL
	if (req.params.param2 || (req.params.param1 && req.params.param1.length >= 11)) {
		req.params.filename = req.params.param2 ?? req.params.param1;
		if (req.params.param2) req.params.pubkey = req.params.param1;
		// The root route (/<sha256>.ext) captures the hash without its extension, and the
		// serve cache is keyed by the stored name: it never matched there. Same name as
		// /api/vN/media/<sha256>.ext gets. The lookup is by hash either way.
		const lastSegment = req.path.split("/").pop() || "";
		if (!req.params.param2 && /^[a-fA-F0-9]{64}$/.test(req.params.filename) && lastSegment.length <= MAX_NAME_LENGTH && lastSegment.startsWith(req.params.filename + ".") && /^[a-fA-F0-9]{64}(\.[a-zA-Z0-9_]+)+$/.test(lastSegment)) {
			req.params.filename = lastSegment;
		}
		return getMediabyURL(req, res);
	}

	// Get media by ID
	if (req.params.param1 && req.params.param1.length < 11) {
		req.params.id = req.params.param1;
		getMediaStatusbyID(req, res, version);
		return;
	}

	res.setHeader("X-Reason", "Bad request");
	return res.status(400).send({"status": "error", "message": "Bad request"});

}

const headMedia = async (req: Request, res: Response): Promise<Response | void> => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`headMedia - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		res.setHeader("X-Reason", reqInfo.comments);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

	// Check if current module is enabled
	if (!isModuleEnabled("media", req.hostname)) {
		logger.info(`headMedia - Attempt to access a non-active module: media | IP:`, reqInfo.ip);
		res.setHeader("X-Reason", "Module is not enabled");
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	logger.info(`headMedia - Request from:`, reqInfo.ip);

	// Get file hash from URL
	const raw = (req.params as any).sha ?? "";
	const hash = String(raw).split(".")[0].toLowerCase();

	if (!hash || !/^[a-f0-9]{64}$/.test(hash)) {
		logger.debug(`headMedia - 400 Missing/invalid hash`, "|", reqInfo.ip);
		res.setHeader("X-Reason", "Missing or invalid hash");
		return res.status(400).send();
	}

	// Same lookup, checks and headers as GET /<sha256> (BUD-01: HEAD is GET without the body).
	res.set("Cross-Origin-Resource-Policy", "cross-origin");
	res.setHeader("Content-Security-Policy", "script-src 'none'; object-src 'none';");

	// Check if file exist on database
	const blob = await resolveBlob(hash, ["id", "filesize", "filename", "pubkey", "hash", "original_hash", "mimetype", "active", "held", "checked", "transactionid", "localPath"], req.hostname, req.path.split("/").pop());
	const fileData = blob ? [blob.row] : [];
	if (blob == null) {
		logger.info(`headMedia - 404 Not found - file not found in database: ${hash}`, "|", reqInfo.ip);
		res.setHeader("X-Reason", "Blob not found");
		return sendUnavailable(res, 404);
	}

	// Banned before storage: a banned hash has to answer "banned" whether or not
	// the bytes are still there. Deleting the object of a banned file is normal
	// housekeeping, and it must not turn a 403 into a 404.
	const rowState = blob.state;
	if (rowState.banned) {
		logger.debug(`headMedia - Forbidden - file is banned: ${hash}`, "|", reqInfo.ip);
		// The same code GET gives on this URL.
		const refusal = bannedRefusal(req, true);
		res.setHeader("X-Reason", refusal.reason);
		return sendUnavailable(res, refusal.code);
	}
	if (rowState.held) {
		logger.info(`headMedia - 404 Not found - file held for review: ${hash}`, "|", reqInfo.ip);
		res.setHeader("X-Reason", "File pending review");
		return sendUnavailable(res, 404);
	}
	// An inactive file must not be confirmed either, or a HEAD still leaks its existence, size and mimetype.
	if (rowState.inactive) {
		logger.info(`headMedia - 404 Not found - file not active: ${hash}`, "|", reqInfo.ip);
		res.setHeader("X-Reason", "File not found");
		return sendUnavailable(res, 404);
	}

	// Check if file exist on storage server. The row says where a local file is,
	// and the stat that gives its size tells if it is there: no second query.
	// Rows without localPath ask as before.
	let filePath = getLocalFilePath(fileData[0].localPath, fileData[0].filename);
	let localSize = -1;
	if (filePath != "") {
		try {
			localSize = (await fs.promises.stat(filePath)).size;
		} catch {
			filePath = "";
		}
	} else {
		filePath = await getFilePath(fileData[0].filename);
	}
	if (filePath == "") {
		logger.info(`headMedia - 404 Not found - file not found on storage server: ${hash}`, "|", reqInfo.ip);
		res.setHeader("X-Reason", "File not found");
		return sendUnavailable(res, 404);
	}

	// Payment required ?
	if (isModuleEnabled("payments", req.hostname) && hasInvoice(fileData[0].transactionid)) {
		const transaction = await checkTransaction(
			req.hostname,
			fileData[0].transactionid,
			"",
			"mediafiles",
			fileData[0].hash != fileData[0].original_hash ? (Number(fileData[0].filesize)/3) : (Number(fileData[0].filesize)),
			0,
			getConfig(req.hostname, ["media", "maxMBfilesize"]) * 1024 * 1024,
			getConfig(req.hostname, ["payments", "satoshi", "mediaMaxSatoshi"]),
			"");		
		
		if (transaction.transactionid != 0 && transaction.isPaid == false && getConfig(req.hostname, ["payments", "satoshi", "mediaMaxSatoshi"]) > 0) {
			res.setHeader("X-Lightning", transaction.paymentRequest);
			res.setHeader("X-Lightning-Amount", transaction.satoshi);
			res.setHeader("X-Reason", `Invoice (${transaction.satoshi}) for hash: ${hash}`);
			return res.status(402).send()
		}
	}

	// Set headers. Size from disk when the file is local, the length GET sends.
	const ext = path.extname(fileData[0].filename).slice(1);
	const mime = fileData[0].mimetype || (await getMimeType(ext)) || "application/octet-stream";
	const isLocal = getConfig(req.hostname, ["storage", "type"]) == "local";
	let size = 0;
	if (isLocal && localSize >= 0) {
		size = localSize;
	} else if (isLocal) {
		try {
			size = (await fs.promises.stat(filePath)).size;
		} catch { /* no-op */ }
	}
	if (!size) size = Number(fileData[0].filesize) || 0;
	res.setHeader("Content-Type", mime);
	res.setHeader("Content-Length", String(size));
	if (isLocal) res.setHeader("Accept-Ranges", "bytes");
	res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
	res.setHeader("CDN-Cache-Control", cdnCacheControl(req, res));
	res.setHeader("ETag", `"${fileData[0].hash || hash}"`);

	logger.info(`headMedia - File found successfully: ${hash}`, "|", reqInfo.ip);

	return res.status(200).send();

};

const getMediaList = async (req: Request, res: Response): Promise<Response> => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`getMediaList - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		res.setHeader("X-Reason", reqInfo.comments);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

	// Check if current module is enabled
	if (!isModuleEnabled("media", req.hostname)) {
		logger.info(`getMediaList - Attempt to access a non-active module: media | IP:`, reqInfo.ip);
		res.setHeader("X-Reason", "Module is not enabled");
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	logger.info(`getMediaList - Request from:`, reqInfo.ip);

	let listType: "Blossom" | "public" | "vanity" | "NIP96";
	const routePath = (req.path || "").toString();
	if (routePath.includes("/listpublic")) {
		listType = "public";
	} else if (routePath.includes("/vanity")) {
		listType = "vanity";
	} else if (routePath.includes("/list")) {
		listType = "Blossom";
	} else if (req.query.page !== undefined && req.query.count !== undefined) {
		listType = "NIP96";
	} else {
		listType = "NIP96"; 
	}

	// Get pubkey from request
	const pubkey = (req.params.pubkey || (req as any).params?.param2 || req.query.pubkey || "").toString();

	// Check if authorization header is valid. A signed request only has to come from
	// the owner (guests can upload, so they can list what they uploaded); the session
	// cookie still needs a registered account.
	const eventHeader = await parseAuthHeader(req, "list", false, req.headers.authorization === undefined, true);
	if (eventHeader.status != "success") {
		if (listType == "NIP96") {
			return res.status(401).send({ result: false, description: eventHeader.message });
		}
		// A token that was sent and doesn't validate is an error, not an anonymous request (BUD-12).
		if (listType == "Blossom" && req.headers.authorization !== undefined) {
			logger.debug(`getMediaList - Invalid authorization header: ${eventHeader.message}`, "|", reqInfo.ip);
			res.setHeader("X-Reason", eventHeader.message);
			return res.status(isPolicyRefusal(eventHeader.message) ? 403 : 401).send({status: "error", message: eventHeader.message});
		}
  		logger.debug(`getMediaList - No auth, public files ${pubkey ? "for pubkey: " + pubkey : ""}`);
  		eventHeader.pubkey = "";
	}

	// Get NIP96 query parameters
	const page = Number(req.query.page) || 0;
	// Reject malformed limit/count query (BUD-12). When the value is present
	// but unparseable / non-positive we 400 instead of silently coercing.
	for (const key of ["count", "limit"] as const) {
		const raw = req.query[key];
		if (raw !== undefined && (Array.isArray(raw) || !/^\d+$/.test(String(raw)) || Number(raw) <= 0)) {
			res.setHeader("X-Reason", `Invalid ${key} parameter`);
			return res.status(400).send({status: "error", message: `Invalid ${key} parameter`});
		}
	}

	// since / until are unix timestamps (up to the last date JS can hold). Anything else used to reach new Date(NaN) and throw.
	for (const key of ["since", "until"] as const) {
		const raw = req.query[key];
		if (raw !== undefined && (Array.isArray(raw) || !/^\d+$/.test(String(raw)) || Number(raw) > 8640000000000)) {
			res.setHeader("X-Reason", `Invalid ${key} parameter`);
			return res.status(400).send({status: "error", message: `Invalid ${key} parameter`});
		}
	}
	let count = Number(req.query.count) || Number(req.query.limit) || 10;
	count > 100 ? count = 100 : count; // Limit count value to 100
	const offset = count * page;

	// Get Blossom query parameters
	const since = req.query.since?.toString() || "0";
	const until = req.query.until?.toString() || "0";

	// Cursor pagination (gallery): when ?before=<id> is present, switch from
	// LIMIT/OFFSET (slow on large tables) to id-keyset pagination, which uses
	// the (active, visibility, checked, id) index. The legacy ?page&count
	// remains for NIP-96 and external consumers.
	const before = Number(req.query.before) || 0;
	const useCursor = before > 0;

	let whereStatement = "";
	let whereFields: (string | number)[] = [];

	// nsfw = '0' on every public listing. It is a promotion filter, not an access
	// one: the file is still served by direct URL (getMediabyURL / headMedia don't
	// look at this flag). The owner's own listing is the documented exception, it
	// returns them carrying the flag so their client can label them instead of
	// making the user think their files were deleted.
	if (listType === "public") {
	// Todos los públicos (tu no-estándar)
	if (useCursor) {
		whereStatement = "active = '1' AND visibility = '1' AND checked = '1' AND nsfw = '0' AND original_hash IS NOT NULL AND id < ? ORDER BY id DESC LIMIT ?";
		whereFields = [before, count];
	} else {
		whereStatement = "active = '1' AND visibility = '1' AND checked = '1' AND nsfw = '0' AND original_hash IS NOT NULL ORDER BY date DESC LIMIT ? OFFSET ?";
		whereFields = [count, offset];
	}

	} else if (listType === "vanity") {
	// Públicos de un pubkey concreto (tu no-estándar)
	if (useCursor) {
		whereStatement = "active = '1' AND visibility = '1' AND checked = '1' AND nsfw = '0' AND original_hash IS NOT NULL AND pubkey = ? AND id < ? ORDER BY id DESC LIMIT ?";
		whereFields = [pubkey, before, count];
	} else {
		whereStatement = "active = '1' AND visibility = '1' AND checked = '1' AND nsfw = '0' AND original_hash IS NOT NULL AND pubkey = ? ORDER BY date DESC LIMIT ? OFFSET ?";
		whereFields = [pubkey, count, offset];
	}

	} else if (listType === "Blossom") {
	// BUD-12 /list/:pubkey (auth opcional)
	const isOwner = eventHeader.pubkey && eventHeader.pubkey === pubkey;
	if (isOwner) {
		whereStatement = "pubkey = ? AND active = '1' AND original_hash IS NOT NULL";
		whereFields = [pubkey];
	} else {
		whereStatement = "pubkey = ? AND active = '1' AND visibility = '1' AND checked = '1' AND nsfw = '0' AND original_hash IS NOT NULL";
		whereFields = [pubkey];
	}
	if (since !== "0") {
		whereStatement += " AND date >= ?";
		whereFields.push(new Date(Number(since) * 1000).toISOString().slice(0, 19).replace("T", " "));
	}
	if (until !== "0") {
		whereStatement += " AND date <= ?";
		whereFields.push(new Date(Number(until) * 1000).toISOString().slice(0, 19).replace("T", " "));
	}
	// BUD-12 pagination: cursor is the sha256 of the last blob of the previous page.
	const cursor = req.query.cursor?.toString().toLowerCase() || "";
	if (cursor != "") {
		if (!/^[a-f0-9]{64}$/.test(cursor)) {
			res.setHeader("X-Reason", "Invalid cursor parameter");
			return res.status(400).send({status: "error", message: "Invalid cursor parameter"});
		}
		const cursorRow = (await dbMultiSelect(["id", "date"], "mediafiles", "pubkey = ? AND hash = ?", [pubkey, cursor], true))[0];
		if (!cursorRow) return res.status(200).send([]);
		whereStatement += " AND (date < ? OR (date = ? AND id < ?))";
		whereFields.push(cursorRow.date, cursorRow.date, cursorRow.id);
	}
	whereStatement += " ORDER BY date DESC, id DESC";
	if (req.query.limit !== undefined || cursor != "") {
		whereStatement += " LIMIT ?";
		whereFields.push(count);
	}

	} else {
		// NIP-96 list. Auth is mandatory here (the request 401s above when it
		// fails) and the query is scoped to eventHeader.pubkey, so this listing is
		// only ever the caller's own files: same reasoning as the Blossom owner
		// case, no nsfw filter, the flag travels in the response instead.
		whereStatement = "pubkey = ? AND active = '1' ORDER BY date DESC LIMIT ? OFFSET ?";
		whereFields = [eventHeader.pubkey, count, offset];
	}

	// Get files and total from database
	const rows = await dbMultiSelect(["id", "filename", "mimetype",  "original_hash", "hash", "filesize", "dimensions", "date", "blurhash", "pubkey", "transactionid", "visibility", "nsfw"],
										"mediafiles",
										`${whereStatement}`,
										whereFields, false);
	const result = await withoutBanned(rows);
	// Where the next page starts, from what was read and not from what is left after
	// the bans: a page with a banned file is shorter and is not the last one.
	const next = useCursor && rows.length == count ? Number(rows[rows.length - 1].id) : null;

	// Only for NIP96 / Public / Vanity
	let total;
	if (listType === "NIP96") {
		total = await dbSelect(
			"SELECT COUNT(*) AS count FROM mediafiles WHERE pubkey = ? AND active = '1'",
			"count",
			[eventHeader.pubkey]
		);
	} else if (useCursor) {
		// Who follows a cursor doesn't need the count, and it reads the whole index.
		total = undefined;
	} else if (listType === "public") {
		// Same predicate as the listing above, or total wouldn't match the rows.
		total = await dbSelect(
			"SELECT COUNT(*) AS count FROM mediafiles WHERE active = '1' AND visibility = '1' AND checked = '1' AND nsfw = '0' AND original_hash IS NOT NULL",
			"count",
			[]
		);
	} else if (listType === "vanity") {
		total = await dbSelect(
			"SELECT COUNT(*) AS count FROM mediafiles WHERE active = '1' AND visibility = '1' AND checked = '1' AND nsfw = '0' AND original_hash IS NOT NULL AND pubkey = ?",
			"count",
			[pubkey]
		);
	}
	
	const unpaid = await getUnpaidInvoices(req.hostname, result.map(e => e.transactionid));
	const files : (BlobDescriptor | NIP94_data)[] = [];
	for (const e of result) {

		if (e.original_hash == null || e.hash == null) {
			logger.debug(`getMediaList - File ${e.filename} has no original_hash or hash, skipping`, "|", reqInfo.ip);
			continue;
		}

		const listedFile: FileData = {
			filename: e.filename,
			originalhash: e.original_hash,
			hash: e.hash,
			filesize: Number(e.filesize),
			date: e.date ? Math.floor(e.date / 1000) : Math.floor(Date.now() / 1000),
			fileid: e.id,
			pubkey: e.pubkey,
			width: Number(e.dimensions?.toString().split("x")[0]),
			height: Number(e.dimensions?.toString().split("x")[1]),
			url: "",
			magnet: "",
			blurhash: e.blurhash,
			no_transform: e.hash == e.original_hash ? true : false,
			media_type: "",
			originalmime: e.mimetype ? e.mimetype : (await getMimeType(e.filename.split('.').pop() || '')) || 'application/octet-stream',
			mimetype: e.mimetype ? e.mimetype : (await getMimeType(e.filename.split('.').pop() || '')) || 'application/octet-stream',
			status: "success",
			description: "",
			outputoptions: "",
			processing_url: "",
			conversionInputPath: "",
			conversionOutputPath: "",
			newFileDimensions: "",
			payment_request: "",
			transaction_id: e.transactionid,
			visibility: e.visibility,
			nsfw: Number(e.nsfw) || 0,
			tenant: req.hostname,
		};

		// Return payment_request if the file is not paid
		listedFile.payment_request = unpaid.get(Number(e.transactionid))?.paymentRequest || "";

		listedFile.url = pubkey != "" ? getFileUrl(listedFile.filename, undefined, req.hostname) : getFileUrl(listedFile.filename, listedFile.pubkey, req.hostname);
	
		const file = listType === "Blossom"
					? await prepareBlobDescriptor(listedFile)
					: await PrepareNIP96_listEvent(listedFile);

		// Expose the DB id and uploader pubkey as top-level fields for cursor
		// pagination and the gallery / admin info panel. NIP-94 / Blossom
		// payloads stay spec-compliant; these are extra fields consumers can
		// ignore.
		(file as any).fileid = listedFile.fileid;
		(file as any).pubkey = listedFile.pubkey;

		files.push(file);
	}

	logger.info(`getMediaList - Successfully listed ${files.length} files`, "|", reqInfo.ip);

	// NIP96, public y vanity -> objeto con {count,total,page,files}
	if (listType !== "Blossom") {
	return res.status(200).send({
		count: files.length,
		...(useCursor ? { next } : { total: total || 0 }),
		page,
		files
	});
	}

	// Blossom -> array de BlobDescriptor
	return res.status(200).send(Array.isArray(files) ? files : [files]);

};

const getMediaStatusbyID = async (req: Request, res: Response, version:string): Promise<Response> => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`getMediaStatusbyID - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		res.setHeader("X-Reason", reqInfo.comments);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

	// Check if current module is enabled
	if (!isModuleEnabled("media", req.hostname)) {
        logger.info(`getMediaStatusbyID - Attempt to access a non-active module: media | IP:`, reqInfo.ip);
		res.setHeader("X-Reason", "Module is not enabled");
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	logger.info(`getMediaStatusbyID - Request from:`, reqInfo.ip);

	// Check if authorization header is valid
	const eventHeader = await parseAuthHeader(req, "getMediaStatusbyID", false, false, false);
	if (eventHeader.status !== "success") {
		if(version != "v2"){return res.status(401).send({"result": false, "description" : eventHeader.message});}
		const result : ResultMessagev2 = {
			status: MediaStatus[1],
			message: eventHeader.message
		}
		res.setHeader("X-Reason", eventHeader.message);
		return res.status(401).send(result);
	}

	const id = req.params.id || req.query.id || "";

	if (!id) {
		logger.debug(`getMediaStatusbyID - 400 Bad request - missing id`, "|", reqInfo.ip);

		//v0 and v1 compatibility
		if(version != "v2"){return res.status(400).send({"result": false, "description" : "missing id"});}

		const result: ResultMessagev2 = {
			status: MediaStatus[1],
			message: "missing id",
		};
		res.setHeader("X-Reason", "missing id");
		return res.status(400).send(result);
	}

	logger.info(`getMediaStatusbyID - Requested file ID: ${id}`, "|", reqInfo.ip);

	const mediaFileData = await dbMultiSelect(["id", "filename", "pubkey", "status", "magnet", "original_hash", "hash", "blurhash", "dimensions", "filesize", "mimetype", "transactionid", "visibility", "nsfw"],
												"mediafiles",
												"id = ? and (pubkey = ? or pubkey = ?)",
												[id, eventHeader.pubkey, getConfig(req.hostname, ["server", "pubkey"])],
												true);

	if (!mediaFileData || mediaFileData.length == 0) {
		logger.debug(`getMediaStatusbyID - File not found in database: ${id}`, "|", reqInfo.ip);

		//v0 and v1 compatibility
		if(version != "v2"){return res.status(404).send({"result": false, "description" : "The requested file was not found"});}

		const result: ResultMessagev2 = {
			status: MediaStatus[1],
			message: "The requested file was not found",
		};
		res.setHeader("X-Reason", "File not found");
		return res.status(404).send(result);
	}

	const { filename, pubkey, status, magnet, original_hash, hash, blurhash, filesize, mimetype, transactionid, visibility, nsfw  } = mediaFileData[0];
	let { dimensions } = mediaFileData[0];

	//Fix dimensions for old API requests
	dimensions == null? dimensions = 0x0 : dimensions;

	//Generate filedata
	const filedata : FileData = {
		filename: filename,
		width: dimensions?.toString().split("x")[0],
		height: dimensions?.toString().split("x")[1],
		filesize: filesize,
		fileid: id.toString(),
		pubkey: pubkey,
		originalhash: original_hash,
		hash: hash,
		url: getFileUrl(filename, pubkey, req.hostname),
		magnet: magnet,
		blurhash: blurhash,
		media_type: "",
		originalmime: mimetype || "",
		mimetype: mimetype || "",
		outputoptions: "",
		// Waiting for payment is told below, with a 402 and the invoice.
		status: status == "unpaid" ? MediaStatus[0] : status,
		description: "The requested file was found",
		processing_url: "", 
		conversionInputPath: "",
		conversionOutputPath: "",
		date: 0,
		no_transform: original_hash == hash ? true : false,
		newFileDimensions: "",
		transaction_id: transactionid,
		payment_request: "",
		visibility: visibility,
		nsfw: Number(nsfw) || 0,
		tenant: req.hostname
	};

	let response = 201;
	const hasFailed = ["failed", "error", "hidden"].includes(filedata.status);
	if (hasFailed) {
		filedata.description = "The file could not be processed";
		res.setHeader("X-Reason", "File processing error");
		response = 404;
	}
	if (filedata.status == "pending" || filedata.status == "processing") {
		filedata.description = "The requested file is processing";
		response = 200;
	}

	logger.info(`getMediaStatusbyID - File found successfully: ${id}`, "|", reqInfo.ip);

	//v0 and v1 compatibility
	if(version != "v2"){return res.status(response).send(await prepareLegacMediaEvent(filedata))}

	// NIP-96: "error" while polling means the processing failed.
	if (hasFailed) {return res.status(response).send({status: MediaStatus[1], message: filedata.description} as ResultMessagev2)}

	if (filedata.status == "processing" || filedata.status == "pending") {
		const processingStatus = await dbSelect("SELECT percentage FROM mediafiles WHERE id = ?", "percentage", [id.toString()]);
		if (processingStatus == undefined) {return res.status(404).send({"result": false, "description" : "The requested file was not found"})}

		const result: NIP96_processing = {
			status: MediaStatus[2],
			message: filedata.description,
			percentage: +processingStatus,
		};
		return res.status(202).send(result);
	}

	if (isModuleEnabled("payments", req.hostname) && hasInvoice(filedata.transaction_id)) {

		const transaction : Transaction = await checkTransaction(
			req.hostname,
			filedata.transaction_id,
			filedata.fileid,
			"mediafiles",
			filedata.hash != filedata.originalhash ? (Number(filedata.filesize)/3) : (Number(filedata.filesize)),
			0,
			getConfig(req.hostname, ["media", "maxMBfilesize"]) * 1024 * 1024,
			getConfig(req.hostname, ["payments", "satoshi", "mediaMaxSatoshi"]),
			filedata.pubkey
		);
		
		if(transaction.isPaid == false){
			filedata.payment_request = transaction.paymentRequest;
			response = 402;
			res.setHeader("X-Lightning", transaction.paymentRequest);
			res.setHeader("X-Lightning-amount", transaction.satoshi);
			res.setHeader("X-Reason", `Invoice (${transaction.satoshi}) for hash: ${filedata.originalhash}`);
		}
	}

	const returnmessage : NIP96_event = await PrepareNIP96_event(filedata);
	return res.status(response).send(returnmessage);

};

/**
 * * Serve a buffer to the client with the correct headers.
 * * @param req - The request object.
 * * @param res - The response object.
 * * @param buffer - The buffer to serve.
 * * @param mime - The MIME type of the buffer.
 * * @param statusCode - The HTTP status code to send (default is calculated based on the prefix).
 * */
/**
 * A blob this server will not serve: an error status and nothing else. Never
 * a stand-in image with 200, which a client would take for the blob itself
 * (BUD-01: the blob or an error). 451 for banned files, 404 for anything
 * missing, inactive or held. Not cached anywhere, so a later change shows.
 */
const sendUnavailable = (res: Response, statusCode: number = 404) => {
	if (res.headersSent) { if (res.writableEnded == false) res.end(); return; }
	res.removeHeader("Content-Length");
	res.removeHeader("Content-Range");
	res.removeHeader("Content-Type");
	res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
	res.setHeader("Expires", "0");
	const reason = String(res.getHeader("X-Reason") || (statusCode == 451 ? "File is banned" : "File not found"));
	return res.status(statusCode).send({"status": "error", "message": reason});
};

const serveBuffer = (req: Request, res: Response, buffer: Buffer, mime: string, noCache: boolean = false, statusCode?: number) => {

	if (buffer.length === 0) {
		res.status(statusCode ?? 204);
		return res.end();
	}

	const size = buffer.length;

	if (noCache) {
		res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
		res.setHeader("Expires", "0");
	} else {
		res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
		res.setHeader("CDN-Cache-Control", cdnCacheControl(req, res));
	}

	res.setHeader("Content-Type", mime);

	const range = applyRange(req, res, size, statusCode);
	if (range == null) return res.end();

	const stream = new Readable();
	stream.push(range.start == 0 && range.end == size - 1 ? buffer : buffer.subarray(range.start, range.end + 1));
	stream.push(null);
	return stream.pipe(res);
};

/**
 * Sets status, Content-Length and Content-Range for a response of `size` bytes,
 * honouring the request Range header for every type (BUD-01). A response with
 * a forced status (402 QR, ...) always goes out whole.
 * @param req - The request object.
 * @param res - The response object.
 * @param size - The size of the body in bytes.
 * @param statusCode - Forced HTTP status, if any.
 * @returns The inclusive window to send, or null after answering 416.
 */
const applyRange = (req: Request, res: Response, size: number, statusCode?: number): { start: number, end: number } | null => {

	res.setHeader("Accept-Ranges", "bytes");

	const range = statusCode === undefined ? parseRangeHeader(req.headers.range, size) : { status: "full" as const };

	if (range.status == "unsatisfiable") {
		res.status(416);
		res.setHeader("Content-Range", `bytes */${size}`);
		res.setHeader("X-Reason", "Range not satisfiable");
		res.setHeader("Cache-Control", "no-store");
		res.removeHeader("CDN-Cache-Control");
		return null;
	}

	if (range.status == "partial") {
		res.status(206);
		res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
		res.setHeader("Content-Length", range.end - range.start + 1);
		return { start: range.start, end: range.end };
	}

	res.status(statusCode ?? 200);
	res.setHeader("Content-Length", size);
	return { start: 0, end: size - 1 };
};

/**
 * * Serve a file from disk to the client without loading it into memory.
 * * Same headers and same status codes as serveBuffer, but the bytes travel
 * * through a read stream, so a 954MB video never becomes a 954MB Buffer.
 * * @param req - The request object.
 * * @param res - The response object.
 * * @param filePath - The path of the file to serve.
 * * @param size - The size of the file in bytes (from fs.stat, never from a buffer).
 * * @param mime - The MIME type of the file.
 * * @param clientIp - The requester IP, only used for logging.
 * * @param noCache - Send the no-store headers instead of the immutable ones.
 * * @param statusCode - The HTTP status code to send (default is calculated based on the prefix).
 * */
const THUMBNAIL_MAX_AGE = 86400;
const THUMBNAIL_FALLBACK_MAX_AGE = 300;

// Browsers keep a blob for a year (the URL is its hash, it never changes), but
// a CDN in front (Cloudflare, ...) only for media.cdnCacheSeconds. A file banned
// or deleted later then drops out of the CDN within that time. Where the Cloudflare
// integration can purge the zone, bans and deletes purge it, so the edge keeps
// blobs for 30 days, but only under a URL the purge sends (res.locals.cdnPurged, set
// by getMediabyURL). CDN-Cache-Control (RFC 9213) is read by CDNs only; 0 leaves it to Cache-Control.
const cdnCacheControl = (req: Request, res: Response): string =>
	cdnCacheValue(getConfig(req.hostname, ["media", "cdnCacheSeconds"]), res.locals?.cdnPurged == true && isCloudflarePurgeReady(req.hostname));

const serveFile = (req: Request, res: Response, filePath: string, size: number, mime: string, clientIp: string, noCache: boolean = false, statusCode?: number, maxAge?: number) => {

	if (size == 0) {
		res.status(statusCode ?? 204);
		return res.end();
	}

	if (noCache) {
		res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
		res.setHeader("Expires", "0");
	} else if (maxAge !== undefined) {
		res.setHeader("Cache-Control", `public, max-age=${maxAge}`);
	} else {
		res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
		res.setHeader("CDN-Cache-Control", cdnCacheControl(req, res));
	}

	res.setHeader("Content-Type", mime);

	const range = applyRange(req, res, size, statusCode);
	if (range == null) return res.end();
	const { start, end } = range;

	// Only the requested window is read from disk, the rest of the file never reaches RAM.
	let stream : fs.ReadStream;
	try {
		stream = fs.createReadStream(filePath, { start, end });
	} catch (err) {
		logger.error(`serveFile - Unable to open a read stream for ${filePath}: ${err}`, "|", clientIp);
		if (res.headersSent == false) res.status(500);
		return res.end();
	}

	// Autoplaying clients drop connections constantly (the gallery removes the src
	// when a tile leaves the viewport). Without this the file descriptor leaks.
	const closeStream = () => {
		if (stream.destroyed == false) stream.destroy();
	};

	res.once("close", closeStream);
	res.once("error", closeStream);
	req.once("aborted", closeStream);

	stream.on("error", async (err : NodeJS.ErrnoException) => {

		logger.error(`serveFile - Error reading ${filePath}: ${err.code || err.message}`, "|", clientIp);
		closeStream();

		// Headers already on the wire: the status code can no longer be changed,
		// so the only honest thing left is to cut the response.
		if (res.headersSent == true || res.writableEnded == true) {
			if (res.destroyed == false) res.destroy();
			return;
		}

		// Nothing sent yet: answer as the file not found path does.
		try {
			res.removeHeader("Content-Length");
			res.removeHeader("Content-Range");
			res.setHeader("X-Original-Content-Type", mime);
			res.setHeader("X-Reason", "File not found");
			sendUnavailable(res, 404);
		} catch (bannerErr) {
			logger.error(`serveFile - Unable to serve the not found banner: ${bannerErr}`, "|", clientIp);
			if (res.writableEnded == false) res.end();
		}

	});

	return stream.pipe(res);
};

const getMediabyURL = async (req: Request, res: Response) => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.debug(`getMediabyURL - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		res.setHeader("X-Reason", reqInfo.comments);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

	// Check if current module is enabled
	if (!isModuleEnabled("media", req.hostname)) {
        logger.debug(`getMediabyURL - Attempt to access a non-active module: media | IP:`, reqInfo.ip);
		res.setHeader("X-Reason", "Module is not enabled");
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	logger.debug(`getMediabyURL - Request from:`, reqInfo.ip);

	//Allow CORS
	res.set("Cross-Origin-Resource-Policy", "cross-origin");

	// Global security headers
	res.setHeader("Content-Security-Policy", "script-src 'none'; object-src 'none';");

	// Initial security checks
	if (
		req.params.pubkey && req.params.pubkey.length > 64 || 
		req.params.pubkey && !validator.matches(req.params.pubkey, /^[a-zA-Z0-9_]+$/) ||
		!req.params.filename || 
		req.params.filename.length > MAX_NAME_LENGTH ||
		!validator.matches(req.params.filename, /^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)*$/)) {
			logger.debug(`getMediabyURL - Bad request - ${req.url}`, "|", reqInfo.ip);
			res.setHeader("X-Reason", "File not found");
			return sendUnavailable(res, 404);
	}

	// Old API compatibility (username instead of pubkey)
	if (req.params.pubkey && req.params.pubkey.length < 64) {
		const hex = await dbSelect("SELECT hex FROM registered WHERE username = ?", "hex", [req.params.pubkey]);
		if (hex) {
			logger.debug(`getMediabyURL - Old API compatibility (username instead of pubkey): ${req.params.pubkey} -> ${hex}`, "|", reqInfo.ip);
			req.params.pubkey = hex as string;
		}
	}

	let adminRequest = false;
	let adminOnly = false;
	let loggedPubkey = "";

	if (req.cookies?.authkey) {

		// Admin authorization header
		const adminHeader = await parseAuthHeader(req, "getMediaByURL", true, true, true);
		if (adminHeader.status == "success") {
			adminRequest = true;
		}

		// Logged user authorization header
		const loggedHeader = await parseAuthHeader(req, "getMediaByURL", false, true, true);
		if (loggedHeader.status == "success") {
			loggedPubkey = loggedHeader.pubkey;
		}
		setAuthCookie(res, adminHeader.authkey || loggedHeader.authkey);
	}

	// Default filetype
	let fileType : string = "application/octet-stream";

	// The name as asked for: the lookup below swaps in the stored one.
	const requestedName = req.params.filename;
	const purgedForm = isPurgedForm(req.hostname, req.path, req.originalUrl);

	// Blossom-style request: no pubkey segment, the filename is a sha256 with an optional extension.
	const blossomHash = (req.params.filename || "").split(".")[0].toLowerCase();
	const isBlossomLookup = !req.params.pubkey && /^[a-f0-9]{64}$/.test(blossomHash);

	// Hash of the served bytes, for the ETag. Known after the lookup below, or from the cache.
	let servedHash = "";

	// localPath of the row, from the lookup below or from the cache: where a local file is.
	let localPath = "";

	// Check if the file is cached, if not, we check the database for the file.
	const cachedStatus = await redisCore.get(req.params.filename + "-" + req.params.pubkey);
	if (cachedStatus === null || cachedStatus === undefined) {

		// Standard gallery compatibility (pubkey/file.ext or pubkey/file)
		let whereFields = "(filename = ? OR original_hash = ?) and pubkey = ?";
		let whereValues = [req.params.filename, req.params.filename, req.params.pubkey];

		// Avatar and banner short URL compatibility (pubkey/avatar.ext or pubkey/banner.ext) (or pubkey/avatar or pubkey/banner)
		if (req.params.filename.startsWith("avatar") || req.params.filename.startsWith("banner")) {
			// The last one that is there: a new one being processed, or that failed, doesn't hide it.
			whereFields = "type = ? and pubkey = ? and status not in ('error', 'failed', 'unpaid', 'processing')";
			whereValues = [req.params.filename.split(".")[0], req.params.pubkey];
		}

		// Filename URL compatibility. Blossom compatibility (filename.ext or filename)
		const orderBy = " ORDER BY id DESC";
		if(!req.params.pubkey) {
			whereFields = "(filename = ? OR original_hash = ?)";
			whereValues = [req.params.filename, req.params.filename];
		}

		const fileFields = ["id", "active", "transactionid", "filesize", "filename", "pubkey", "mimetype", "hash", "original_hash", "visibility", "held", "checked", "localPath"];

		// Blossom GET /<sha256>(.ext): the hash names the blob, the extension doesn't matter (BUD-01),
		// and every row of the blob decides together (resolveBlob).
		let filedata: any[] = [];
		let blobState: ServeState | null = null;
		if (isBlossomLookup) {
			const blob = await resolveBlob(blossomHash, fileFields, req.hostname, requestedName);
			if (blob) {
				filedata = [blob.row];
				blobState = blob.state;
			}
		} else {
			filedata = await dbMultiSelect(fileFields, "mediafiles", whereFields + orderBy, whereValues, true);
		}
		if (filedata[0] == undefined || filedata[0] == null) {
			logger.debug(`getMediabyURL - 404 Not found - ${req.url}`, "| Returning not found media file.", reqInfo.ip);
			if (isBlossomLookup) {
				res.setHeader("X-Reason", "Blob not found");
				return sendUnavailable(res, 404);
			}
			res.setHeader("X-Reason", "File not found");
			res.setHeader('X-Original-Content-Type', "image/webp");
			return sendUnavailable(res, 404);
		}

		// Allways set the correct filename
		req.params.filename = filedata[0].filename

		// file extension checks and media type
		const ext = path.extname(req.params.filename).slice(1);
		fileType = filedata[0].mimetype || (await getMimeType(ext)) || "application/octet-stream";
		res.setHeader("Content-Type", fileType);

		const rowState = blobState || await getServeState(filedata[0]);
		const isBanned = rowState.banned;
		if (isBanned && adminRequest == true) {adminOnly = true}
		if (isBanned && adminRequest == false) {
			logger.debug(`getMediabyURL - 403 Forbidden - ${req.url} | File is banned: ${filedata[0].original_hash}`, reqInfo.ip);
			const refusal = bannedRefusal(req, isBlossomLookup);
			res.setHeader("X-Reason", refusal.reason);
			res.setHeader('X-Original-Content-Type', fileType);
			return sendUnavailable(res, refusal.code);
		}

		// Held (guest upload through Tor) and not reviewed yet: same answer as an
		// inactive file. Admins still see it, so it can be reviewed.
		const heldForReview = rowState.held;
		if ((rowState.inactive || heldForReview) && adminRequest == true) {adminOnly = true}
		if (heldForReview && adminRequest == false) {
			logger.debug(`getMediabyURL - File held for review - ${req.url}`, "|", reqInfo.ip);
			res.setHeader("X-Reason", "File pending review");
			res.setHeader('X-Original-Content-Type', fileType);
			return sendUnavailable(res, 404);
		}
		if (rowState.inactive && adminRequest == false) {
			logger.debug(`getMediabyURL - 401 File not active - ${req.url}`, "returning not found media file |", reqInfo.ip, "|", "cached:", cachedStatus ? true : false);
			res.setHeader("X-Reason", "File not found");
			res.setHeader('X-Original-Content-Type', fileType);
			return sendUnavailable(res, 404);
		}

		// Check if exist a transaction for this media file and if it is paid. Check preimage
		const transaction : Transaction = !hasInvoice(filedata[0].transactionid) ? {...emptyTransaction} : await checkTransaction(
			req.hostname,
			filedata[0].transactionid,
			filedata[0].id,
			"mediafiles",
			filedata[0].hash != filedata[0].original_hash ? (Number(filedata[0].filesize)/3) : (Number(filedata[0].filesize)),
			0,
			getConfig(req.hostname, ["media", "maxMBfilesize"]) * 1024 * 1024,
			getConfig(req.hostname, ["payments", "satoshi", "mediaMaxSatoshi"]),
			req.params.pubkey ? req.params.pubkey : filedata[0].pubkey
		);
		
		// BUD-07: a preimage in X-Lightning unlocks the file; a proof that can't be accepted gets a 400 with X-Reason.
		if (isModuleEnabled("payments", req.hostname) && transaction.isPaid == false && adminRequest == false) {
			const lightningProof = await checkLightningProof(req.hostname, req.headers["x-lightning"]?.toString(), transaction.transactionid.toString());
			if (lightningProof.status == "valid") transaction.isPaid = true;
			if (lightningProof.status == "invalid") {
				logger.debug(`getMediabyURL - 400 Bad request - ${lightningProof.reason} ${req.url}`, "|", reqInfo.ip);
				res.setHeader("Content-Type", "text/plain");
				res.setHeader("X-Reason", lightningProof.reason);
				return res.status(400).send(lightningProof.reason);
			}
		}

		// If the GET request has no authorization, we return a QR code with the payment request.
		const isUnpaid = isModuleEnabled("payments", "") && transaction.paymentHash != "" && transaction.isPaid == false;
		if (isUnpaid && adminRequest == true) {adminOnly = true}
		if (isUnpaid && adminRequest == false) {
			logger.debug(`getMediabyURL - 200 Paid media file ${req.url}`, "|", reqInfo.ip, "|", "cached:", cachedStatus ? true : false);
			const qrCode = await generateQRCode(transaction.paymentRequest, 
									"Invoice amount: " + transaction.satoshi + " sats", 
									"This file will be unlocked when the Lightning invoice " + 
									"is paid. Then, it will be freely available to everyone", 
									filedata[0].mimetype.toString().startsWith("video") ? "video" : "image");

			filedata[0].mimetype.startsWith("video") ? res.setHeader('Content-Type', "video/mp4") : res.setHeader('Content-Type', "image/webp");

			res.setHeader('X-Lightning', transaction.paymentRequest);
			res.setHeader('X-Lightning-Amount', transaction.satoshi);
			res.setHeader('X-Original-Content-Type', fileType);
			res.setHeader("X-Reason", `Invoice (${transaction.satoshi}) for hash: ${filedata[0].original_hash}`);
			return serveBuffer(req, res, qrCode.buffer, qrCode.type, true, 402);
		}
		
		servedHash = filedata[0].hash || "";
		localPath = filedata[0].localPath || "";

		// Long edge cache only for a URL a ban or delete purges (lib/servecache.ts).
		res.locals.cdnPurged = purgedForm && purgedNames(filedata[0], !!req.params.pubkey).includes(requestedName);

		// The value carries what a cached hit needs to answer without the database: the
		// served hash (ETag), the mime type and the localPath. "0" still means inactive.
		// Nothing waits for the write. Only for the stored name itself: reads use the name asked
		// for, and another file can own the stored one (<hash>.webp, untouched and converted).
		if (!adminRequest && loggedPubkey == "" && requestedName == req.params.filename) {
			redisCore.set(req.params.filename + "-" + req.params.pubkey, JSON.stringify({ h: servedHash, m: fileType, p: localPath }), {EX: getConfig(req.hostname, ["redis", "expireTime"])});
		}

	}

	if (cachedStatus && cachedStatus.startsWith("{")) {
		try {
			const cached = JSON.parse(cachedStatus);
			if (typeof cached.h == "string" && /^[a-f0-9]{64}$/.test(cached.h)) servedHash = cached.h;
			if (typeof cached.m == "string" && cached.m != "") fileType = cached.m;
			if (typeof cached.p == "string") localPath = cached.p;
		} catch { /* unreadable value: served as the bare flag below */ }
	}
	// Values written before the cache carried the path: the bare hash, or "1".
	if (cachedStatus && /^[a-f0-9]{64}$/.test(cachedStatus)) servedHash = cachedStatus;

	// A hit is keyed by the stored name, so the name asked for is the stored one.
	if (cachedStatus) res.locals.cdnPurged = purgedForm;

	if (cachedStatus === "0") {
		logger.debug(`getMediabyURL -  401 File not active - ${req.url}`, "returning not found media file |", reqInfo.ip, "|", "cached:", cachedStatus ? true : false);
		res.setHeader('Content-Type', 'image/webp');
		res.setHeader("X-Reason", "File not active");
		res.setHeader('X-Original-Content-Type', "image/webp");
		return sendUnavailable(res, 404);
	}

	// mediaPath checks
	const mediaLocation = getConfig(req.hostname, ["storage", "type"]);
	logger.debug(`getMediabyURL - Media location: ${mediaLocation}`, "|", reqInfo.ip);

	if (mediaLocation == "local") {
		const mediaPath = path.normalize(path.resolve(getConfig(req.hostname, ["storage", "local", "mediaPath"])));
		if (!mediaPath) {
			logger.error(`getMediabyURL - 500 Internal Server Error - mediaPath not set`, "|", reqInfo.ip);
			res.setHeader("X-Reason", "Internal Server Error");
			res.setHeader('X-Original-Content-Type', fileType);
			return sendUnavailable(res, 500);
		}

		// Check if file exist on storage server. The row (or the cached hit) already
		// says where it is, and the stat below tells if it is there; without a
		// localPath the database is asked as before.
		const fileName = getLocalFilePath(localPath, req.params.filename) || await getFilePath(req.params.filename);
		if (fileName == ""){
			logger.debug(`getMediabyURL - 404 Not found - ${req.url}`, "| Returning not found media file.", reqInfo.ip);
			res.setHeader('X-Original-Content-Type', fileType);
			res.setHeader("X-Reason", "File not found");
			return sendUnavailable(res, 404);
		}

		// Try to prevent directory traversal attacks
		if (!path.normalize(path.resolve(fileName)).startsWith(mediaPath)) {
			logger.debug(`getMediabyURL - 403 Forbidden - ${req.url}`, "| Returning not found media file.", reqInfo.ip);
			res.setHeader("X-Reason", "Forbidden");
			res.setHeader('X-Original-Content-Type', fileType);
			return sendUnavailable(res, 403);
		}

		if (fileType === "application/octet-stream") {
			const extFromPath = path.extname(fileName).slice(1);
			const guessed = (await getMimeType(extFromPath)) || "application/octet-stream";
			fileType = guessed;
		}

		// Size from stat, never from a buffer: reading the file just to know how big it is
		// is what filled the RAM with 954MB videos.
		let fileSize = 0;
		try {
			const fileStat = await fs.promises.stat(fileName);
			fileSize = fileStat.size;
		} catch (err) {
			// A file that isn't there is an ordinary 404, as when getFilePath found none.
			if ((err as NodeJS.ErrnoException).code == "ENOENT") logger.debug(`getMediabyURL - 404 Not found - ${req.url}`, "| Returning not found media file.", reqInfo.ip);
			else logger.error(`getMediabyURL - 404 Not found - unable to stat ${fileName}: ${err}`, "|", reqInfo.ip);
			res.setHeader('X-Original-Content-Type', fileType);
			res.setHeader("X-Reason", "File not found");
			return sendUnavailable(res, 404);
		}

		logger.debug(`getMediabyURL - Media file found successfully: ${req.url}`, "|", reqInfo.ip, "|", "cached:", cachedStatus ? true : false);
		// Thumbnails, square (?w=400) or in the shape of the file (?h=320). Served after every check above, so a banned or
		// unpaid file can't leak through its thumbnail.
		// Not immutable: a ban can't purge the edge, so thumbnails expire in a day. When there
		// is no thumbnail (busy, undecodable) the original goes out under their URL for a
		// few minutes only, so the edge asks again instead of keeping the original for a year.
		const thumbWidth = Number(req.query.w);
		const thumbHeight = Number(req.query.h);
		const keepShape = !thumbnailWidths.includes(thumbWidth) && thumbnailHeights.includes(thumbHeight);
		const isVideo = fileType.startsWith("video/");
		if ((isVideo || fileType.startsWith("image/")) && (keepShape || thumbnailWidths.includes(thumbWidth))) {
			const thumbPath = await getLocalThumbnail(fileName, keepShape ? thumbHeight : thumbWidth, isVideo, keepShape);
			if (thumbPath != "") {
				try {
					const thumbStat = await fs.promises.stat(thumbPath);
					return serveFile(req, res, thumbPath, thumbStat.size, "image/webp", reqInfo.ip, adminOnly, undefined, THUMBNAIL_MAX_AGE);
				} catch (err) {
					logger.warn(`getMediabyURL - Thumbnail vanished, serving the original: ${thumbPath}: ${err}`, "|", reqInfo.ip);
				}
			}
			if (isVideo) {
				// Whoever asked wants a picture, not the whole video.
				res.setHeader("Cache-Control", adminOnly ? "no-store, private" : `public, max-age=${THUMBNAIL_FALLBACK_MAX_AGE}`);
				res.setHeader("X-Reason", "No thumbnail for this video");
				return res.status(404).end();
			}
			return serveFile(req, res, fileName, fileSize, fileType, reqInfo.ip, adminOnly, undefined, THUMBNAIL_FALLBACK_MAX_AGE);
		}

		// A banned, inactive or unpaid file only reaches an admin. Never let a shared cache keep it.
		if (servedHash != "") res.setHeader("ETag", `"${servedHash}"`);
		if (!adminOnly && fileSize > 0) countDownload(req, servedHash);
		return serveFile(req, res, fileName, fileSize, fileType, reqInfo.ip, adminOnly);

	} else if (mediaLocation == "remote") {

		const url = await getRemoteFile(req.params.filename);
		if (url == "") {
			logger.error(`getMediabyURL - 500 Internal Server Error - remote URL not found`, "|", reqInfo.ip);
			res.setHeader("X-Reason", "Internal Server Error");
			res.setHeader('X-Original-Content-Type', fileType);
			return sendUnavailable(res, 500);

		}
		// Gives up when the client leaves, or when the storage server doesn't answer in 30 s.
		const remoteAbort = new AbortController();
		const remoteTimer = setTimeout(() => remoteAbort.abort(), 30000);
		req.on("close", () => remoteAbort.abort());
		let remoteFile: Awaited<ReturnType<typeof fetch>>;
		try {
			remoteFile = await fetch(url, { signal: remoteAbort.signal });
		} catch (error) {
			logger.error(`getMediabyURL - Remote file server did not answer: ${error}`, "|", reqInfo.ip);
			res.setHeader("X-Reason", "File not found");
			res.setHeader('X-Original-Content-Type', fileType);
			return sendUnavailable(res, 504);
		} finally {
			clearTimeout(remoteTimer);
		}
		if (!remoteFile.ok || !remoteFile.body ) {
			logger.error('`getMediabyURL - Failed to fetch from remote file server || ' + req.params.filename, reqInfo.ip);
			res.setHeader("X-Reason", "File not found");
			res.setHeader('X-Original-Content-Type', fileType);
			return sendUnavailable(res, 404);
		}

		if (fileType === "application/octet-stream") {
			try {
				const extFromUrl = path.extname(new URL(url).pathname).slice(1);
				const guessed = (await getMimeType(extFromUrl)) || "application/octet-stream";
				fileType = guessed;
			} catch {/* no-op */}
		}

		const reader = remoteFile.body.getReader();
		const stream = new Readable({
		read() {
			reader.read().then(({ done, value }) => {
			if (done) {
				this.push(null);
			} else {
				this.push(Buffer.from(value));
			}
			}).catch((err) => { this.destroy(err); });
		}
		});

		logger.debug(`getMediabyURL - Media file found successfully (pipe from remote server): ${req.url}`, "|", reqInfo.ip, "|", "cached:", cachedStatus ? true : false);
		// Same headers HEAD sends (BUD-01): the length the storage reports for the object.
		res.setHeader('Content-Type', fileType);
		const remoteLength = remoteFile.headers.get("content-length");
		if (remoteLength && !remoteFile.headers.get("content-encoding")) res.setHeader("Content-Length", remoteLength);
		if (adminOnly) {
			res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
		} else {
			res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
			res.setHeader("CDN-Cache-Control", cdnCacheControl(req, res));
		}
		if (servedHash != "") res.setHeader("ETag", `"${servedHash}"`);
		if (!adminOnly) countDownload(req, servedHash);
		res.status(200);
		// pipeline listens for errors on both ends: a storage read that fails mid-way cuts
		// this response instead of raising an uncaught 'error' that takes the process down.
		pipeline(stream, res, (err) => {
			if (err) logger.warn(`getMediabyURL - Remote file stream ended with an error: ${req.params.filename}: ${err.message}`, "|", reqInfo.ip);
		});

	}

};

interface OwnFileResult { status: "success" | "error"; code: number; message: string; legacy: string }

/**
 * The uploader shows or hides one of their own files in the public listings.
 * Shared by PUT /media/:id/visibility and the account page's bulk action, so
 * both leave the same audit row and clear the same cache.
 * @param fileRef the file's id or original hash
 */
const setOwnFileVisibility = async (pubkey: string, fileRef: string, visibility: string, tenant: string, ip: string): Promise<OwnFileResult> => {

	if (visibility != "1" && visibility != "0") return { status: "error", code: 400, message: "Invalid visibility value", legacy: "Invalid visibility value" };

	// By row id only for an all-digits id: MySQL reads a hash starting with digits as a number.
	const byId = /^\d{1,12}$/.test(fileRef);
	const fileData = await dbMultiSelect(["id", "filename", "visibility", "original_hash"], "mediafiles", `${byId ? "id" : "original_hash"} = ? and pubkey = ?`, [fileRef, pubkey], true);
	if (fileData.length == 0) return { status: "error", code: 404, message: "Media visibility not updated, media file not found", legacy: "Media visibility not updated, media file not found" };

	const update = await dbUpdate("mediafiles", {"visibility": visibility}, ["id", "pubkey"], [fileData[0].id, pubkey]);
	if (!update) return { status: "error", code: 404, message: "Media visibility not updated, media file not found", legacy: "Media visibility not updated, media file not found" };

	// Visibility belongs to the uploader, so this one is on them and not on any
	// moderator. Audited all the same: it is the difference between a file being
	// listed and not being listed.
	await logAuditEvent({
		eventtype: "visibility_changed",
		origintable: "mediafiles",
		originid: fileData[0].id,
		actor: pubkey,
		source: "user",
		tenant: tenant,
		pubkey: pubkey,
		ip: ip,
		filehash: fileData[0].original_hash || "",
		previous_value: fileData[0].visibility,
		new_value: visibility,
	});

	await redisCore.del(fileData[0].filename + "-" + pubkey);

	const message = "Media visibility has changed with value " + visibility;
	return { status: "success", code: 200, message, legacy: message };
};

/**
 * The uploader deletes one of their own files: the row always, the stored
 * file only when no other row points at it. Shared by DELETE /media/:id and
 * the account page's bulk action.
 * @param fileRef the file's hash, original hash, filename or row id
 * @param allowId false for Blossom, which never addresses a blob by row id
 */
const deleteOwnFile = async (pubkey: string, fileRef: string, tenant: string, ip: string, allowId: boolean = true): Promise<OwnFileResult> => {

	// The blob is matched by hash (the served one first, then the upload hash of a
	// transformed file) or stored filename. By row id only for an all-digits id:
	// MySQL would coerce a hash starting with digits to a number.
	const idHash = fileRef.split(".")[0].toLowerCase();
	const byId = allowId && /^\d+$/.test(fileRef);
	const selectedFile = await dbMultiSelect(	["id", "filename", "hash", "original_hash", "mimetype", "active", "status"],
												"mediafiles",
												`pubkey = ? and (hash = ? OR original_hash = ? OR filename = ?${byId ? " OR id = ?" : ""}) ORDER BY (hash = ?) DESC, id DESC`,
												byId ? [pubkey, idHash, idHash, fileRef, fileRef, idHash] : [pubkey, idHash, idHash, fileRef, idHash],
												true);
	if (selectedFile.length == 0) return { status: "error", code: 404, message: "Mediafile not found", legacy: "Mediafile deletion not found" };

	// The row is what keeps a banned or hidden file from coming back, so its uploader can't delete it.
	const isHidden = selectedFile[0].active != "1" && !["error", "failed"].includes(String(selectedFile[0].status));
	const isFileBanned = await isAnyEntityBanned([
		{ id: selectedFile[0].id, table: "mediafiles" },
		{ id: selectedFile[0].original_hash, table: "mediafiles" },
		{ id: selectedFile[0].hash, table: "mediafiles" },
	]);
	if (isHidden || isFileBanned) return { status: "error", code: 403, message: HIDDEN_REASON, legacy: HIDDEN_REASON };

	const fileid = selectedFile[0].id;
	const filename = selectedFile[0].filename;
	if (filename === undefined || filename === null || filename === "") {
		logger.error("deleteOwnFile - Error getting file data from database", pubkey, fileid, "|", ip);
		return { status: "error", code: 500, message: "Error getting file data from database", legacy: "Error getting file data from database" };
	}

	// Several rows can share one stored file (same hash): only the last one deletes it.
	const removed = await deleteStoredFile(fileid, filename, () => dbDelete("mediafiles", ["id", "pubkey"], [fileid, pubkey]));
	if (removed.status == "storage") {
		logger.error(`deleteOwnFile - Error deleting file from storage server`, pubkey, filename, "|", ip);
		return { status: "error", code: 500, message: "Error deleting file from storage server", legacy: "Error deleting file from remote server" };
	}
	if (removed.status != "success") {
		return { status: "error", code: 404, message: "Mediafile not found on database", legacy: "Mediafile  not found on database" };
	}

	await dropFileTags(fileid);

	// The mediafiles row is gone, so this entry is the only trace left of the
	// file. It carries the filename and both hashes for that reason.
	await logAuditEvent({
		eventtype: "deleted",
		origintable: "mediafiles",
		originid: fileid,
		actor: pubkey,
		source: "user",
		tenant: tenant,
		pubkey: pubkey,
		ip: ip,
		filehash: selectedFile[0].original_hash || "",
		details: {filename: filename, hash: selectedFile[0].hash || "", storagedeleted: removed.fileDeleted},
	});

	// The row is gone, so it goes as it was read. Other uploaders of the same blob keep
	// it servable; their URLs only miss the edge once. The Redis scan doesn't hold the answer.
	void purgeServedFiles([{ filename: filename, hash: selectedFile[0].hash, original_hash: selectedFile[0].original_hash, pubkey: pubkey, mimetype: selectedFile[0].mimetype }]);

	return {
		status: "success",
		code: 200,
		message: `Mediafile deletion with id: ${fileid}, filename: ${filename} and pubkey: ${pubkey} successful`,
		legacy: `Mediafile deletion for id: ${fileid}, filename: ${filename} and pubkey ${pubkey} successful`,
	};
};

const updateMediaVisibility = async (req: Request, res: Response, version: string): Promise<Response> => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.debug(`updateMediaVisibility - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		res.setHeader("X-Reason", reqInfo.comments);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

	// Check if current module is enabled
	if (!isModuleEnabled("media", req.hostname)) {
        logger.info(`updateMediaVisibility - Attempt to access a non-active module: media | IP:`, reqInfo.ip);
		res.setHeader("X-Reason", "Module is not enabled");
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	//Update media visibility
	logger.info(`updateMediaVisibility - Request from:`, reqInfo.ip);

	// Check if authorization header is valid
	const eventHeader = await parseAuthHeader(req, "updateMediaVisibility", false, true, true, true);
	if (eventHeader.status !== "success") {
		res.setHeader("X-Reason", eventHeader.message);
		return res.status(401).send({"result": eventHeader.status, "description" : eventHeader.message});
	}

	logger.debug(`updateMediaVisibility - pubkey: ${eventHeader.pubkey} | fileId: ${req.params.fileId} | visibility: ${req.params.visibility}`, "|", reqInfo.ip);

	//Check if fileId is not empty
	if (!req.params.fileId) {
		logger.debug("RES -> 400 Bad request - missing fileId", "|", reqInfo.ip);
		const result: ResultMessage = {
			result: false,
			description: "missing fileId",
		};
		res.setHeader("X-Reason", "missing fileId");
		return res.status(400).send(result);
	}

	//Check if visibility is valid
	if (req.params.visibility != "1" && req.params.visibility != "0") {
		logger.debug("RES -> Invalid visibility value", "|", reqInfo.ip);
		const result: ResultMessage = {
			result: false,
			description: "Invalid visibility value",
		};
		return res.status(400).send(result);
	}

	const changed = await setOwnFileVisibility(eventHeader.pubkey, req.params.fileId, req.params.visibility, req.hostname, reqInfo.ip);
	if (changed.status != "success") {
		logger.debug(`updateMediaVisibility - ${changed.code} - ${changed.message}`, "|", reqInfo.ip);
		if (version != "v2") return res.status(changed.code).send({"result": false, "description" : changed.message});
		res.setHeader("X-Reason", changed.code == 404 ? "Media file not found" : changed.message);
		return res.status(changed.code).send({status: "error", message: changed.message} as ResultMessagev2);
	}

	logger.info(`updateMediaVisibility - Media visibility updated successfully`, "|", reqInfo.ip);
	if (version != "v2") return res.status(200).send({"result": true, "description" : changed.message});
	return res.status(200).send({status: "success", message: changed.message} as ResultMessagev2);

};

const deleteMedia = async (req: Request, res: Response, version:string): Promise<Response> => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.debug(`deleteMedia - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		res.setHeader("X-Reason", reqInfo.comments);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

	// Check if current module is enabled
	if (!isModuleEnabled("media", req.hostname)) {
        logger.info(`deleteMedia - Attempt to access a non-active module: media | IP:`, reqInfo.ip);
		res.setHeader("X-Reason", "Module is not enabled");
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	//Check if fileId is not empty
	if (!req.params.id || req.params.id === "" || req.params.id === undefined || req.params.id === null) {
		logger.debug(`deleteMedia - 400 Bad request - missing fileId`, "|", reqInfo.ip);
		if(version != "v2"){return res.status(400).send({"result": false, "description" : "missing fileId"});}
		const result: ResultMessagev2 = {
			status: "error",
			message: "missing fileId",
		};
		res.setHeader("X-Reason", "missing fileId");
		return res.status(400).send(result);
	}

	//Check if fileId length is > 70
	if (req.params.id.length > 70) {
		logger.debug(`deleteMedia - 400 Bad request - fileId too long`, "|", reqInfo.ip);
		if(version != "v2"){return res.status(400).send({"result": false, "description" : "fileId too long"});}
		const result: ResultMessagev2 = {
			status: "error",
			message: "fileId too long",
		};
		res.setHeader("X-Reason", "fileId too long");
		return res.status(400).send(result);
	}

	// Check if authorization header is valid
	// A signed request (BUD-11 / NIP-98) only has to come from the uploader: the
	// select below matches the file by pubkey. Guests can upload, so they must be
	// able to delete what they uploaded (BUD-02). The session cookie still needs
	// a registered account.
	const eventHeader = await parseAuthHeader(req, "delete", false, req.headers.authorization === undefined, true, true);
	if (eventHeader.status !== "success") {
		
		//v0 and v1 compatibility
		if(version != "v2"){return res.status(401).send({"result": false, "description" : eventHeader.message});}

		const result : ResultMessagev2 = {
			status: MediaStatus[1],
			message: eventHeader.message
		}
		res.setHeader("X-Reason", eventHeader.message);
		return res.status(isPolicyRefusal(eventHeader.message) ? 403 : 401).send(result);

	}

	
	logger.info(`deleteMedia - Request from:`, reqInfo.ip);

	const deleted = await deleteOwnFile(eventHeader.pubkey, req.params.id, req.hostname, reqInfo.ip, eventHeader.kind != BUDKinds.BUD11_auth);
	if (deleted.status != "success") {
		logger.debug(`deleteMedia - ${deleted.code} - ${deleted.message}`, eventHeader.pubkey, req.params.id, "|", reqInfo.ip);
		//v0 and v1 compatibility
		if (version != "v2") return res.status(deleted.code).send({"result": false, "description" : deleted.legacy});
		res.setHeader("X-Reason", deleted.code == 500 ? "Internal Server Error" : deleted.message);
		return res.status(deleted.code).send({status: MediaStatus[1], message: deleted.message} as ResultMessagev2);
	}

	//v0 and v1 compatibility
	if (version != "v2") return res.status(200).send({result: true, description: deleted.legacy});

	logger.info(`deleteMedia - File deletion successfully: ${deleted.message}`, "|", reqInfo.ip);
	return res.status(200).send({status: MediaStatus[0], message: deleted.message});

};

const headUpload = async (req: Request, res: Response): Promise<Response> => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`headUpload - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		res.setHeader("X-Reason", reqInfo.comments);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

	// Check if current module is enabled
	if (!isModuleEnabled("media", req.hostname)) {
		logger.info(`headUpload - Attempt to access a non-active module: media | IP:`, reqInfo.ip);
		res.setHeader("X-Reason", "Module is not enabled");
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	logger.info(`headUpload - Request from:`, reqInfo.ip);

	// Pre-flight verb depends on which endpoint we were routed to.
	const headEndpoint = getUploadEndpoint(req.method, req.path);
	const eventHeader = await parseAuthHeader(req, headEndpoint, false, false, false);
	if (eventHeader.status != "success") {
		// An x tag that doesn't cover X-SHA-256 is invalid auth (401, BUD-11 table), a refused pubkey is policy (403).
		const result : ResultMessagev2 = {
			status: MediaStatus[1],
			message: eventHeader.message
		}
		res.setHeader("X-Reason", eventHeader.message);
		return res.status(isPolicyRefusal(eventHeader.message) ? 403 : 401).send(result);

	}

	// Check if the pubkey is banned
	const isBanned = await isEntityBanned(eventHeader.pubkey, "registered");
	if (isBanned) {
		logger.debug(`headUpload - 403 Forbidden - Pubkey banned: ${eventHeader.pubkey}`, "|", reqInfo.ip);
		res.header("X-Reason", "Pubkey banned");
		return res.status(403).send();
	}

	// Same rule as the upload itself: guests only when public uploads are allowed.
	if (await hasAccount(eventHeader.pubkey) == false && getConfig(req.hostname, ["media", "allowPublicUploads"]) == false) {
		logger.info(`headUpload - 403 Forbidden - public uploads not allowed`, "|", reqInfo.ip);
		res.setHeader("X-Reason", "public uploads not allowed");
		return res.status(403).send();
	}

	const sizeHeader = req.headers['x-content-length'];
	const type = Array.isArray(req.headers['x-content-type']) ? req.headers['x-content-type'][0] || "" : req.headers['x-content-type'] || "";
	const hash = String((Array.isArray(req.headers['x-sha-256']) ? req.headers['x-sha-256'][0] : req.headers['x-sha-256']) || "").toLowerCase();
	const size = Number(sizeHeader) || 0;

	// 411 when X-Content-Length is missing, 400 for malformed sha or other.
	if (sizeHeader === undefined || sizeHeader === "" || !Number.isFinite(size) || size <= 0) {
		res.setHeader("X-Reason", "Missing or invalid X-Content-Length");
		return res.status(411).send();
	}
	if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) {
		res.setHeader("X-Reason", "Missing or malformed X-SHA-256");
		return res.status(400).send();
	}
	if (type == "") {
		res.setHeader("X-Reason", "Missing X-Content-Type");
		return res.status(400).send();
	}

	// 413 if the declared size exceeds the configured maximum.
	const maxBytes = getConfig(req.hostname, ["media", "maxMBfilesize"]) * 1024 * 1024;
	if (Number.isFinite(maxBytes) && maxBytes > 0 && size > maxBytes) {
		res.setHeader("X-Reason", "Payload too large");
		return res.status(413).send();
	}

	// Storage quota, so a client learns it before sending the body (BUD-06).
	// A file the key already has takes no more.
	const ownFile = await dbMultiSelect(["id"], "mediafiles", `${headEndpoint == "media" ? "original_hash" : "hash"} = ? AND pubkey = ? AND active = '1' AND status NOT IN (${UNSTORED_STATUS.map(() => "?").join(", ")})`, [hash, eventHeader.pubkey, ...UNSTORED_STATUS], true);
	const quotaRefusal = ownFile.length > 0 ? null : await checkUploadQuota(eventHeader.pubkey, size, req.hostname);
	if (quotaRefusal) {
		res.setHeader("X-Reason", quotaRefusal);
		return res.status(413).send();
	}

	// Check if the MIME type is allowed
	if(!(await getAllowedMimeTypes()).includes(plainMime(type))){
		res.setHeader("X-Reason", "Filetype not allowed");
		return res.status(415).send();
	}

	// Check if the file hash is banned
	const sameFiles = await dbMultiSelect(["id", "pubkey", "hash", "original_hash"], "mediafiles", "(original_hash = ? OR hash = ?)", [hash, hash], false, `LIMIT ${BLOB_ROWS_LIMIT}`);
	const isHashBanned = await isFileBanned(sameFiles, hash);
	if (isHashBanned) {
		logger.debug(`headUpload - 403 Forbidden - SHA-256 hash banned: ${hash}`, "|", reqInfo.ip);
		res.header("X-Reason", "SHA-256 hash banned");
		return res.status(403).send();
	}

	if (await isBlobHidden(hash)) {
		logger.debug(`headUpload - 403 Forbidden - Same bytes as a hidden file: ${hash}`, "|", reqInfo.ip);
		res.header("X-Reason", HIDDEN_REASON);
		return res.status(403).send();
	}

	// The price the upload itself will have: whole, or a third when the server converts the file.
	const converts = headEndpoint == "media" && getConfig(req.hostname, ["media", "transform", "enabled"]) != false && /^(image|video)\//.test(type);
	const ownInvoice = (await dbMultiSelect(["transactionid"], "mediafiles", `${converts ? "original_hash" : "hash"} = ? AND pubkey = ?`, [hash, eventHeader.pubkey], true))[0]?.transactionid;

	// Stored for free before it had a price: it still has none, as in the upload.
	if (ownFile.length > 0 && !hasInvoice(ownInvoice)) {
		if (req.headers["x-upload-quote"] == "1") res.setHeader("X-Upload-Price", 0);
		res.setHeader("X-Reason", "Upload allowed");
		return res.status(200).send();
	}

	// Our upload page adds up its files and pays them from the balance: it wants the price, not an invoice for each.
	if (req.headers["x-upload-quote"] == "1" && areDepositsOpen(req.hostname) && await hasAccount(eventHeader.pubkey)) {
		const quote = await priceUpload(req.hostname, hasInvoice(ownInvoice) ? ownInvoice.toString() : "", converts ? size / 3 : size, maxBytes, getConfig(req.hostname, ["payments", "satoshi", "mediaMaxSatoshi"]), eventHeader.pubkey);
		res.setHeader("X-Upload-Price", quote.satoshi);
		res.setHeader("X-Upload-Balance", quote.balance);
		res.setHeader("X-Reason", "Upload allowed");
		return res.status(200).send();
	}

	const transaction : Transaction = await quoteTransaction(
		req.hostname,
		hasInvoice(ownInvoice) ? ownInvoice.toString() : "",
		uploadReference(hash, eventHeader.pubkey),
		"mediafiles",
		converts ? size / 3 : size,
		maxBytes,
		getConfig(req.hostname, ["payments", "satoshi", "mediaMaxSatoshi"]),
		eventHeader.pubkey
	);

	if (transaction.transactionid == 0 && transaction.satoshi > 0 && getConfig(req.hostname, ["payments", "allowUnpaidUploads"]) == false) {
		res.setHeader("Retry-After", "60");
		res.setHeader("X-Reason", "Payments are not available right now, try again later");
		return res.status(503).send();
	}

	if (transaction.transactionid != 0 && transaction.isPaid == false && getConfig(req.hostname, ["payments", "satoshi", "mediaMaxSatoshi"]) > 0) {
		res.setHeader("X-Lightning", transaction.paymentRequest);
		res.setHeader("X-Lightning-Amount", transaction.satoshi);
		res.setHeader("X-Reason", `Invoice (${transaction.satoshi}) for hash: ${hash}`);
		return res.status(402).send();
	}

	logger.info(`headUpload - 200 OK - Upload allowed successfully`, "|", reqInfo.ip);
	res.header("X-Reason", "Upload allowed");
	return res.status(200).send();
}

/**
 * GET /processing/<job>: how a deferred PUT /media is going. 202 while it is
 * converted; then what the upload would have answered, the descriptor or the error.
 */
const getUploadJob = async (req: Request, res: Response): Promise<Response> => {
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`getUploadJob - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		res.setHeader("X-Reason", reqInfo.comments);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}
	if (!isModuleEnabled("media", req.hostname)) {
		res.setHeader("X-Reason", "Module is not enabled");
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	res.setHeader("Cache-Control", "no-store");
	const job = await readUploadJob(req.params.job);
	if (!job) {
		res.setHeader("X-Reason", "Unknown or expired upload");
		return res.status(404).send({"status": "error", "message": "Unknown or expired upload"});
	}
	if (job.answer) {
		if (job.answer.code >= 400) res.setHeader("X-Reason", "Media could not be processed");
		return res.status(job.answer.code).send(job.answer.body);
	}

	const [row] = await dbMultiSelect(["percentage"], "mediafiles", "id = ?", [job.fileid], true);
	res.setHeader("Retry-After", "1");
	return res.status(202).send({ status: MediaStatus[2], message: "The file is being processed", percentage: Number(row?.percentage) || 0 });
};

const reportBlob = async (req: Request, res: Response): Promise<Response> => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`reportBlob - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		res.setHeader("X-Reason", reqInfo.comments);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

	// Check if current module is enabled
	if (!isModuleEnabled("media", req.hostname)) {
		logger.info(`reportBlob - Attempt to access a non-active module: media | IP:`, reqInfo.ip);
		res.setHeader("X-Reason", "Module is not enabled");
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	// BUD-09 reporting can be turned off without disabling the whole media module.
	if (getConfig(req.hostname, ["media", "reports", "enabled"]) === false) {
		logger.info(`reportBlob - BUD-09 reporting disabled by config | IP:`, reqInfo.ip);
		res.setHeader("X-Reason", "Reports disabled");
		return res.status(403).send({"status": "error", "message": "Reports disabled"});
	}

	logger.info(`reportBlob - Request from:`, reqInfo.ip);

	// Body must be a NIP-56 / kind 1984 nostr event in JSON form.
	if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
		logger.debug(`reportBlob - 400 Bad request - Body is not a JSON object`, "|", reqInfo.ip);
		res.setHeader("X-Reason", "Body must be a kind 1984 nostr event");
		return res.status(400).send({status: "error", message: "Body must be a kind 1984 nostr event"});
	}

	// Validate event shape, signature, kind and presence of at least one x tag.
	const validation = await isBUD09ReportValid(req.body as Event, req);
	if (validation.status !== "success") {
		res.setHeader("X-Reason", validation.message);
		return res.status(400).send(validation);
	}

	// At least one x tag must reference a hash we actually host.
	const xHashes = (req.body as Event).tags.filter(t => t[0] === "x" && /^[a-f0-9]{64}$/i.test(t[1])).map(t => t[1].toLowerCase());
	if (xHashes.length > 0) {
		const placeholders = xHashes.map(() => "?").join(",");
		const found = await dbMultiSelect(["id"], "mediafiles", `(original_hash IN (${placeholders}) OR hash IN (${placeholders}))`, [...xHashes, ...xHashes], false);
		if (!found || found.length === 0) {
			res.setHeader("X-Reason", "No referenced blob exists on this server");
			return res.status(400).send({status: "error", message: "No referenced blob exists on this server"});
		}
	}

	// The same report sent again is not an error: it is already here (idempotent 200).
	const known = await dbMultiSelect(["id"], "events", "event_id = ?", [(req.body as Event).id], true);
	if (known.length > 0) {
		logger.info(`reportBlob - Report already stored: ${(req.body as Event).id}`, "|", reqInfo.ip);
		return res.status(200).send({status: "success", message: "Report accepted"});
	}

	// Persist the report.
	const stored = await saveBlobReport(req.body as Event, req);
	if (!stored) {
		logger.warn(`reportBlob - Report not stored for event: ${(req.body as Event).id} | ${reqInfo.ip}`);
		res.setHeader("X-Reason", "Report not stored");
		return res.status(500).send({status: "error", message: "Report not stored"});
	}

	logger.info(`reportBlob - Report stored successfully`, "|", reqInfo.ip);
	const report = req.body as Event;
	tellPlugins("report.after", req.hostname, {pubkey: report.pubkey, ip: reqInfo.ip, hashes: xHashes, type: String(report.tags.find(t => t[0] === "x")?.[2] || "other"), content: String(report.content || "")});
	return res.status(200).send({status: "success", message: "Report accepted"});
}

// Endpoint-specific entry points. Both delegate to uploadMedia which now
// asserts the auth event kind matches the mode (24242 for Blossom, 27235 for NIP-96).
const uploadBlossom = (req: Request, res: Response, version: string) => uploadMedia(req, res, version, "blossom");
const uploadNip96   = (req: Request, res: Response, version: string) => uploadMedia(req, res, version, "nip96");

export { uploadBlossom,
		uploadNip96,
		getMedia,
		getMediaList,
		withoutBanned,
		headMedia,
		getUploadJob,
		getMediabyURL,
		deleteMedia,
		updateMediaVisibility,
		setOwnFileVisibility,
		deleteOwnFile,
		headUpload,
		reportBlob };