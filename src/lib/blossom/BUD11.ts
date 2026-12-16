
import crypto from "crypto";
import { authHeaderResult } from "../../interfaces/authorization.js";
import { Event } from "nostr-tools";
import { Request } from "express";
import { logger } from "../logger.js";
import { BUDKinds } from "../../interfaces/blossom.js";
import { isPubkeyValid } from "../authorization.js";
import { getClientInfo } from "../security/ips.js";
import { getConfig } from "../config/core.js";
import { isEventValid } from "../nostr/core.js";
import { getHostInfo } from "../utils.js";
import { initRedis } from "../redis/client.js";

const redisCore = await initRedis(0, false);

// Max TTL for the anti-replay key. Caps how long a client can pin a Redis entry
// via a far-future `expiration` tag. 24h is well above any realistic auth window.
const MAX_REPLAY_TTL = 60 * 60 * 24;

// Endpoints that, per the BUD-11 table, MUST carry an `x` tag scoping the event
// to a specific blob hash. Other endpoints (list, get, ...) leave `x` optional.
const X_TAG_REQUIRED_ENDPOINTS = new Set(["upload", "delete", "media", "mirror"]);

// `t` verb each endpoint requires when it differs from the endpoint name (BUD-11 table).
const ENDPOINT_VERBS: Record<string, string> = { mirror: "upload" };

// A `server` tag is a lowercase domain name, nothing else (no scheme, port, path or list).
const DOMAIN_NAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

// Seconds a client clock may run ahead of ours.
const CLOCK_SKEW = 30;

// Our own cdn. subdomain and the bare domain are the same server.
const stripCdn = (host: string): string => (host || "").toLowerCase().replace(/^cdn\./, "");

/**
 * Checks the BUD-11 rule for created_at: it MUST be in the past. Clients with a
 * clock slightly ahead get CLOCK_SKEW seconds; no maximum age, the `expiration`
 * tag bounds the token.
 *
 * @param createdAt - The event created_at.
 * @param now - Current unix time in seconds.
 * @returns True when created_at is an integer not after now + CLOCK_SKEW.
 */
const isCreatedAtValid = (createdAt: number, now: number): boolean => {
	return Number.isInteger(createdAt) && createdAt <= now + CLOCK_SKEW;
};

/**
 * Checks that one of the event `t` tags is exactly the verb the endpoint requires.
 *
 * @param tags - The event tags.
 * @param verb - The required verb (get, upload, list, delete, media).
 * @returns True when any `t` tag carries that verb.
 */
const hasEndpointVerb = (tags: string[][], verb: string): boolean => {
	return tags.some(tag => tag[0] === "t" && tag[1] === verb);
};

/**
 * Checks the BUD-11 `server` scoping. Without `server` tags the token is valid
 * everywhere; with them one must be exactly one of our hostnames. A value that
 * is not a lowercase domain name never matches, except an http(s) origin of
 * one (`https://cdn.nostrcheck.me`), which some clients send.
 *
 * @param tags - The event tags.
 * @param hosts - Hostnames this server answers as.
 * @returns True when the token is not server-scoped or is scoped to us.
 */
const isServerTagValid = (tags: string[][], hosts: string[]): boolean => {
	const serverTags = tags.filter(tag => tag[0] === "server").map(tag => tag[1] || "");
	if (serverTags.length == 0) return true;
	const allowed = new Set(hosts.map(stripCdn).filter(h => h.length > 0));
	return serverTags.some(value => {
		const domain = value.replace(/^https?:\/\/([^/]+)\/?$/, "$1");
		return DOMAIN_NAME.test(domain) && allowed.has(stripCdn(domain));
	});
};

// Read verbs: BUD-11 lets a token be reused until it expires (clients poll /list with one).
const REPLAY_FREE_VERBS = new Set(["list", "get"]);

/**
 * Normalised target of a request for the anti-replay key: lowercase, without the
 * /api/vN/media prefix, the file extension or the query string, so the same blob
 * reached through another spelling is the same target. /list keeps its page
 * (cursor, limit).
 *
 * @param path - The request path, without query string.
 * @param query - The parsed query string.
 * @returns The target, e.g. `/upload`, `/<sha256>`, `/list/<pubkey>?cursor=<sha256>`.
 */
const getReplayTarget = (path: string, query: Record<string, unknown> = {}): string => {
	let target = (path || "").toLowerCase().replace(/\/+$/, "").replace(/^\/api\/v\d+\/media(?=\/|$)/, "") || "/media";
	target = target.replace(/^(.*\/[^/.]+)\.[^/]*$/, "$1");
	if (target.startsWith("/list/")) {
		const page = ["cursor", "limit"].filter(key => typeof query[key] == "string").map(key => `${key}=${String(query[key]).toLowerCase()}`).join("&");
		if (page != "") target += `?${page}`;
	}
	return target;
};

/**
 * Anti-replay key for an auth event, scoped to the request method and target, so
 * one token can still cover several blobs (multiple `x` tags) but the same
 * request can't be sent twice.
 *
 * @param eventId - The auth event id.
 * @param method - The request method.
 * @param target - The normalised target (getReplayTarget).
 * @returns The Redis key.
 */
const getReplayKey = (eventId: string, method: string, target: string): string => {
	const scope = crypto.createHash("sha256").update(`${method} ${target}`).digest("hex").substring(0, 32);
	return `auth:seen:${eventId}:${scope}`;
};


/**
 * Parses a Blossom authorization event (kind 24242) and checks if it is valid. Visit for more information:
 * https://github.com/hzrd149/blossom/blob/master/buds/11.md
 *
 * This method always check if the event pubkey is banned.
 *
 * @param authevent - The BUD-11 authorization event.
 * @param req - The request object.
 * @param endpoint - The endpoint verb of the request (must match the event `t` tag).
 * @param checkAdminPrivileges - Check if the event pubkey has admin privileges.
 * @param checkRegistered - Check if the event pubkey is registered.
 * @param checkActive - Check if the event pubkey is active.
 * @returns A promise that resolves to a VerifyResultMessage object.
  */
const isBUD11AuthValid = async (authevent: Event, req: Request, endpoint: string, checkAdminPrivileges = true, checkRegistered = true, checkActive = true): Promise<authHeaderResult> => {

	// Check if event is valid
	try {
		// Id and signature only. created_at is checked below, with CLOCK_SKEW; a limit
		// here would reject a slightly fast clock before that check is reached.
		const validEvent = await isEventValid(authevent, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
		if (validEvent.status !== "success") {
			logger.warn(`isBUD11AuthValid - Auth header event is not valid: ${validEvent.message}`, "|", getClientInfo(req).ip);
			return {status: "error", message: `Auth header event is not valid: ${validEvent.message}`, authkey: "", pubkey: "", kind: 0};
		}
	} catch (error) {
		logger.error(`isBUD11AuthValid - Internal server error: ${error}`, "|", getClientInfo(req).ip);
		return {status: "error", message: "Auth header event is not valid", authkey: "", pubkey: "", kind: 0};
	}


    // Check if event authorization kind is valid (Must be 24242)
	try {
		const eventkind: number = +authevent.kind;
		if (eventkind == null || eventkind == undefined || eventkind != BUDKinds.BUD11_auth) {
			logger.warn(`isBUD11AuthValid - Auth header event kind is not 24242, event: ${authevent.id}, kind: ${eventkind} | ${getClientInfo(req).ip}`);
			return {status: "error", message: "Auth header event kind is not 24242", authkey: "", pubkey: "", kind: 0};
		}

	} catch (error) {
		logger.error(`isBUD11AuthValid - Internal server error: ${error}`, "|", getClientInfo(req).ip);
		return {status: "error", message: "Auth header event kind is not 24242", authkey: "", pubkey: "", kind: 0};
	}


	// Check if created_at is in the past
	try {
		const created_at = authevent.created_at;
		const now = Math.floor(Date.now() / 1000);

        // Check if created_at is in the past
        if (!isCreatedAtValid(created_at, now)) {
			logger.warn(`isBUD11AuthValid - Auth header event created_at is not in the past, header: ${created_at} <> server: ${now} | ${getClientInfo(req).ip}`);
            return {status: "error", message: "Auth header event created_at is not in the past", authkey: "", pubkey: "", kind: 0};
        }
	} catch (error) {
		logger.error(`isBUD11AuthValid - Internal server error: ${error}`, "|", getClientInfo(req).ip);
		return {status: "error", message: "Auth header event created_at is not in the past", authkey: "", pubkey: "", kind: 0};
	}

    // Check if the expiration tag is set
    const expirationTag = authevent.tags.find(tag => tag[0] === "expiration");
    if (!expirationTag) {
		logger.warn(`isBUD11AuthValid - Auth header event expiration tag is not set | ${getClientInfo(req).ip}`);
        return {status: "error", message: "Auth header event expiration tag is not set", authkey: "", pubkey: "", kind: 0};
    }

    // Check if expiration tag is a unix timestamp
    const expiration = +expirationTag[1];
    if (isNaN(expiration)) {
		logger.warn(`isBUD11AuthValid - Auth header event expiration tag is not a unix timestamp | ${getClientInfo(req).ip}`);
        return {status: "error", message: "Auth header event expiration tag is not a unix timestamp", authkey: "", pubkey: "", kind: 0};
    }

    // Check if expiration is in the future
    const nowTs = Math.floor(Date.now() / 1000);
    if (expiration < nowTs) {
        logger.warn(`isBUD11AuthValid - Auth header event expired: ${expiration} < ${nowTs} | ${getClientInfo(req).ip}`);
        return {status: "error", message: "Auth header event expired", authkey: "", pubkey: "", kind: 0};
    }

    // BUD-11 requires a human-readable `content` field. Warn if missing; do not block (backward compat).
    if (!authevent.content || authevent.content.trim() == "") {
        logger.warn(`isBUD11AuthValid - Auth header event is missing content field | ${getClientInfo(req).ip}`);
    }

    // Event endpoint (`t` tag). One of them must be exactly the verb the endpoint requires.
	const requiredVerb = ENDPOINT_VERBS[endpoint] || endpoint;
	const eventEndpoint = authevent.tags.filter(tag => tag[0] === "t").map(tag => tag[1]).join(",");

	// Check if event authorization t tag is valid (Must be the same as the server endpoint)
	try {

		const devMode = getConfig(null, ["environment"]) == "development";
		if (devMode) {
			logger.warn(`isBUD11AuthValid - DEVMODE: Setting 't'(endpoint) tag same as the endpoint URL: ${eventEndpoint} <> ${requiredVerb}`, "|", getClientInfo(req).ip);
		}
		if (!devMode && !hasEndpointVerb(authevent.tags, requiredVerb)) {
			logger.warn(`isBUD11AuthValid - Auth header (Blossom) event endpoint is not valid: ${eventEndpoint} <> ${requiredVerb} | ${getClientInfo(req).ip}`);
			return {status: "error", message: `Auth header (Blossom) event endpoint is not valid: ${eventEndpoint} <> ${requiredVerb}`, authkey: "", pubkey: "", kind: 0};
		}
	} catch (error) {
		logger.error(`isBUD11AuthValid - Internal server error: ${error}`, "|", getClientInfo(req).ip);
		return {status: "error", message: "Auth header (Blossom) event endpoint is not valid", authkey: "", pubkey: "", kind: 0};
	}

    // `server` tag is optional. If present, one of them MUST be our domain name, written as a
    // lowercase domain (BUD-11), or its http(s) origin. `cdn.nostrcheck.me` and `nostrcheck.me` match each other.
    try {
        const hosts = [req.hostname, getHostInfo(req.hostname).hostname];
        if (!isServerTagValid(authevent.tags, hosts)) {
            const serverTags = authevent.tags.filter(tag => tag[0] === "server").map(tag => tag[1]);
            logger.warn(`isBUD11AuthValid - Auth header server tag does not include this host: ${serverTags.join(",")} <> ${hosts.join("|")} | ${getClientInfo(req).ip}`);
            return {status: "error", message: "Auth header server tag does not include this host", authkey: "", pubkey: "", kind: 0};
        }
    } catch (error) {
        logger.error(`isBUD11AuthValid - Internal server error: ${error}`, "|", getClientInfo(req).ip);
        return {status: "error", message: "Auth header server tag validation failed", authkey: "", pubkey: "", kind: 0};
    }

    // This is not from BUD-11 spec, check local pubkey validation
	if (await isPubkeyValid(authevent.pubkey, checkAdminPrivileges, checkRegistered, checkActive) == false) {
		logger.warn(`isBUD11AuthValid - Auth header pubkey is not valid: ${authevent.pubkey} | ${getClientInfo(req).ip}`);
		return {status: "error", message: "Auth header pubkey is not valid", authkey: "", pubkey: "", kind: 0};
	}

	// For upload/delete the `x` tag is required and must scope to the blob being acted upon.
	// Cross-check against (a) the uploaded file buffer when present, (b) the `X-SHA-256` header
	// when present (BUD-11 HEAD /upload pre-flight). Multiple `x` tags are allowed per spec.
	if (X_TAG_REQUIRED_ENDPOINTS.has(endpoint)) {
		const xTags = authevent.tags.filter(tag => tag[0] === "x").map(tag => tag[1]);
		if (xTags.length == 0) {
			logger.warn(`isBUD11AuthValid - Missing x tag on ${endpoint} auth | ${getClientInfo(req).ip}`);
			return {status: "error", message: `Missing x tag on ${endpoint} auth`, authkey: "", pubkey: "", kind: 0};
		}

		const xSha256Header = Array.isArray(req.headers['x-sha-256']) ? req.headers['x-sha-256'][0] : req.headers['x-sha-256'];
		if (xSha256Header && !xTags.includes(xSha256Header)) {
			logger.warn(`isBUD11AuthValid - x tag does not match X-SHA-256 header: ${xTags.join(",")} <> ${xSha256Header} | ${getClientInfo(req).ip}`);
			return {status: "error", message: "x tag does not match X-SHA-256 header", authkey: "", pubkey: "", kind: 0};
		}

		// For endpoints whose URL carries the target blob hash (DELETE /<sha256>,
		// mirror variants...), the `x` tag must include it. This binds the signed
		// event to the specific blob that the URL refers to, per BUD-11.
		const urlHash = (req.params?.id || "").toLowerCase().split(".")[0];
		if (/^[a-f0-9]{64}$/.test(urlHash) && !xTags.map(x => x.toLowerCase()).includes(urlHash)) {
			logger.warn(`isBUD11AuthValid - x tag does not match URL blob hash: ${xTags.join(",")} <> ${urlHash} | ${getClientInfo(req).ip}`);
			return {status: "error", message: "x tag does not match URL blob hash", authkey: "", pubkey: "", kind: 0};
		}

		const files = (req as any).files;
		const file = Array.isArray(files) && files.length > 0 ? files[0] : null;
		if (file && file.buffer) {
			const fileHash = crypto.createHash("sha256").update(file.buffer).digest("hex");
			if (!xTags.includes(fileHash)) {
				logger.warn(`isBUD11AuthValid - Blob hash mismatch: ${xTags.join(",")} <> ${fileHash} | ${getClientInfo(req).ip}`);
				return {status: "error", message: "Blob hash mismatch", authkey: "", pubkey: "", kind: 0};
			}
		}
	}

	// The replay memory lasts MAX_REPLAY_TTL at most, so a write token older than that
	// would be usable again however far its `expiration` is.
	const checkReplay = !REPLAY_FREE_VERBS.has(requiredVerb);
	if (checkReplay && Math.floor(Date.now() / 1000) - authevent.created_at > MAX_REPLAY_TTL) {
		logger.warn(`isBUD11AuthValid - Auth event older than the replay window: ${authevent.id} | ${getClientInfo(req).ip}`);
		return {status: "error", message: "Auth event is too old", authkey: "", pubkey: "", kind: 0};
	}

	// Anti-replay: reject if the same event.id was already used for this same request
	// (method + target) before its expiration. TTL is capped so a far-future `expiration`
	// can't pin the key indefinitely. HEAD requests are skipped: BUD-06 pre-flight reuses
	// the same auth event for the subsequent PUT. Read verbs are skipped too.
	if (checkReplay && req.method !== "HEAD") {
		const ttl = Math.min(MAX_REPLAY_TTL, Math.max(1, expiration - Math.floor(Date.now() / 1000)));
		const seen = await redisCore.setNX(getReplayKey(authevent.id, req.method, getReplayTarget(req.path, req.query as Record<string, unknown>)), "1", ttl);
		if (!seen) {
			logger.info(`isBUD11AuthValid - Auth event already used (replay): ${authevent.id} | ${getClientInfo(req).ip}`);
			return {status: "error", message: "Auth event already used", authkey: "", pubkey: "", kind: 0};
		}
	}

	logger.info(`isBUD11AuthValid - Auth header is valid: ${authevent.id} | ${getClientInfo(req).ip}`);
    return {status: "success", message: "Auth header is valid", authkey: "", pubkey: authevent.pubkey, kind: +authevent.kind};
}

export { isBUD11AuthValid, isCreatedAtValid, hasEndpointVerb, isServerTagValid, getReplayTarget, getReplayKey };
