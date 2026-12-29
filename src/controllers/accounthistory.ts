import { once } from "events";
import { Request, Response } from "express";
import { Event } from "nostr-tools";

import { accountKey } from "./account.js";
import { logger } from "../lib/logger.js";
import { getConfig, isModuleEnabled } from "../lib/config/core.js";
import { getClientInfo } from "../lib/security/ips.js";
import { dbMultiSelect } from "../lib/database/core.js";
import { calculateSatoshi } from "../lib/payments/core.js";
import { getQuota, UNSTORED_STATUS } from "../lib/quota.js";
import { importBatch, ownEventPages, OwnPage, parseBatch, restoreSigned } from "../lib/relay/history.js";
import { HEX64 } from "../interfaces/nostr.js";

/**
 * Moving house: a person's notes out of this relay and into it, and what is
 * missing here of the files they have on other servers. Only the signed-in
 * key's own things; nothing here connects to another server.
 */

const DOWNLOADS_MAX = 4;
// A client that stops reading keeps its place this long.
const STALLED_MS = 60 * 1000;
const downloads = new Set<string>();

const relayOff = (req: Request, res: Response): boolean => {
	if (isModuleEnabled("relay", req.hostname)) return false;
	res.status(403).send({ status: "error", message: "Module is not enabled" });
	return true;
};

// The relay code opens its workers and its store on import: only asked for when the relay is on.
const relayParts = async () => ({
	...await import("../lib/relay/database.js"),
	...await import("../lib/relay/store/shadow.js"),
	...await import("../lib/relay/bans.js"),
	...await import("../interfaces/relay.js"),
	...await import("../lib/relay/utils.js"),
});

/**
 * GET /api/v2/account/events
 * Every event of the signed-in key this relay keeps, private messages included,
 * as a file with one signed event per line, newest first. Sent as it is read.
 */
const downloadAccountEvents = async (req: Request, res: Response): Promise<Response | void> => {
	const pubkey = await accountKey(req, res, "accountEvents");
	if (!pubkey || relayOff(req, res)) return;

	if (downloads.has(pubkey)) return res.status(409).send({ status: "error", message: "Your notes are already being downloaded" });
	if (downloads.size >= DOWNLOADS_MAX) {
		res.setHeader("Retry-After", "60");
		return res.status(503).send({ status: "error", message: "Too many downloads at once, try again in a minute" });
	}
	downloads.add(pubkey);

	const closed = new AbortController();
	res.once("close", () => closed.abort());
	const stats = { sent: 0, damaged: 0 };
	try {
		const relay = await relayParts();
		const tenantid = getConfig(req.hostname, ["relay", "isolated"]) === true ? Number(res.locals.reqInfo?.domainId) || 1 : undefined;
		const now = Math.floor(Date.now() / 1000);
		const own: Event[] = [];
		for (const waiting of [relay.eventStore.pending, relay.eventStore.pendingArchive]) for (const event of waiting.values()) {
			if (event.pubkey == pubkey && (tenantid == undefined || event.tenantid == tenantid)) own.push(relay.expandEvent(event));
		}
		let kinds: number[] | null = null;

		const read = async (until: number, limit: number): Promise<OwnPage> => {
			if (relay.isServingFromStore()) {
				const page = await relay.queryRelayStore([{ authors: [pubkey], until, limit }], limit, { ...relay.getRelayBans(), tenantid });
				if (page?.status == "success" && (page.complete || page.more)) return { events: page.events, more: page.more };
				if (relay.isStoreOnly()) throw new Error(`the LMDB store did not answer (${page?.message || "out of time"})`);
				// MySQL has the same events.
				logger.warn(`downloadAccountEvents - The LMDB store did not answer (${page?.message || "out of time"}), reading from the database | ${pubkey}`);
			}
			kinds ??= await relay.getAuthorKindsDB(pubkey);
			const events = await relay.getAuthorEventsDB(pubkey, kinds, until, limit, tenantid);
			return { events, more: events.length >= limit };
		};
		const hidden = (event: Event): boolean => {
			const expiration = Number(event.tags.find(tag => tag[0] == "expiration")?.[1]);
			return relay.isRelayHidden(event) || relay.eventStore.pendingDelete?.has(event.id) || (Number.isFinite(expiration) && expiration < now);
		};

		const start = (): void => {
			if (res.headersSent) return;
			res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
			res.setHeader("Content-Disposition", `attachment; filename="nostr-notes-${new Date().toISOString().slice(0, 10)}.jsonl"`);
			res.setHeader("Cache-Control", "no-store");
		};
		for await (const page of ownEventPages(read, hidden, own)) {
			if (closed.signal.aborted) return;
			let lines = "";
			for (const event of page) {
				const signed = restoreSigned(event);
				if (!signed) { stats.damaged++; continue; }
				lines += JSON.stringify(signed) + "\n";
				stats.sent++;
			}
			start();
			if (lines != "" && !res.write(lines)) await once(res, "drain", { signal: AbortSignal.any([closed.signal, AbortSignal.timeout(STALLED_MS)]) });
		}
		start();
		res.end();
		logger.info(`downloadAccountEvents - ${stats.sent} events${stats.damaged ? `, ${stats.damaged} left out because their id no longer matches` : ""} | ${pubkey}`, "|", getClientInfo(req).ip);
	} catch (error) {
		if (closed.signal.aborted) return;
		logger.error(`downloadAccountEvents - Error after ${stats.sent} events: ${error} | ${pubkey}`);
		if (!res.headersSent) return res.status(500).send({ status: "error", message: "Your notes could not be read, try again later" });
		// Cut, so the browser says the download failed instead of keeping a part as if it were all.
		res.destroy();
	} finally {
		downloads.delete(pubkey);
	}
};

// One batch at a time: checking signatures is work for the only thread.
const importing = new Set<string>();
const IMPORTS_AT_ONCE = 2;

/**
 * POST /api/v2/account/events, a batch of the signed-in key's own events: one per
 * line, or a JSON array. Each goes through the relay as if it came in an EVENT
 * message. Answers how many were stored, how many were here, how many were
 * refused and why, and the ids to send again after `wait` seconds.
 */
const importAccountEvents = async (req: Request, res: Response): Promise<Response | void> => {
	const pubkey = await accountKey(req, res, "accountEvents");
	if (!pubkey || relayOff(req, res)) return;

	if (typeof req.body != "string") return res.status(415).send({ status: "error", message: "Send application/x-ndjson, one event per line, or application/json, a list of events" });
	const batch = parseBatch(req.body);
	if (!batch) return res.status(413).send({ status: "error", message: "Too many events at once" });
	if (batch.length == 0) return res.status(400).send({ status: "error", message: "No events" });

	const { isRelayMember } = await import("../lib/relay/members.js");
	// What AUTH asks of who publishes over the relay (NIP-42).
	if (getConfig(req.hostname, ["relay", "limitation", "auth_required"]) === true && !await isRelayMember(pubkey)) {
		return res.status(403).send({ status: "error", message: "This relay is only for its members" });
	}

	if (importing.size >= IMPORTS_AT_ONCE && !importing.has(pubkey)) {
		res.setHeader("Retry-After", "5");
		return res.status(429).send({ status: "error", message: "Others are bringing their notes right now, try again in a few seconds" });
	}
	if (importing.has(pubkey)) {
		res.setHeader("Retry-After", "5");
		return res.status(429).send({ status: "error", message: "Another batch of yours is still being stored" });
	}
	importing.add(pubkey);
	try {
		const { getStoredEventIds } = await import("../lib/relay/database.js");
		const { takeOwnEvent } = await import("./relay.js");
		// On an isolated tenant the same event may be here for another one: the relay looks.
		const isolated = getConfig(req.hostname, ["relay", "isolated"]) === true;
		const result = await importBatch(batch, pubkey,
			async ids => isolated ? new Set<string>() : getStoredEventIds(ids),
			event => takeOwnEvent(event, res.locals.reqInfo),
			Number(getConfig(req.hostname, ["relay", "limitation", "max_message_length"])) || 256000);
		logger.info(`importAccountEvents - ${result.stored} stored, ${result.already} already here, ${batch.length - result.stored - result.already - result.later.length} refused, ${result.later.length} for later | ${pubkey}`, "|", getClientInfo(req).ip);
		return res.status(200).send({ status: "success", ...result });
	} catch (error) {
		logger.error(`importAccountEvents - Error: ${error} | ${pubkey}`);
		return res.status(500).send({ status: "error", message: "The notes could not be stored, try again later" });
	} finally {
		importing.delete(pubkey);
	}
};

const MISSING_MAX = 5000;

/**
 * POST /api/v2/account/files/missing { files: [{ sha256, size }] }
 * Which of these files the signed-in key doesn't have here, what each would cost
 * (`sats`, 0 when free), and the room left: `room` in bytes, null without a quota.
 */
const missingAccountFiles = async (req: Request, res: Response): Promise<Response | void> => {
	const pubkey = await accountKey(req, res, "accountFiles");
	if (!pubkey) return;
	if (!isModuleEnabled("media", req.hostname)) return res.status(403).send({ status: "error", message: "Module is not enabled" });

	const files = new Map<string, number>();
	for (const file of Array.isArray(req.body?.files) ? req.body.files : []) {
		if (HEX64.test(String(file?.sha256))) files.set(String(file.sha256), Math.max(0, Number(file.size) || 0));
	}
	if (files.size > MISSING_MAX) return res.status(413).send({ status: "error", message: `At most ${MISSING_MAX} files at once` });

	// By the bytes served: a file converted on upload isn't the original, that one is still missing.
	const here = new Set<string>();
	const hashes = [...files.keys()];
	for (let i = 0; i < hashes.length; i += 500) {
		const chunk = hashes.slice(i, i + 500);
		const rows = await dbMultiSelect(["hash"], "mediafiles", `pubkey = ? AND active = '1' AND status NOT IN (${UNSTORED_STATUS.map(() => "?").join(", ")}) AND hash IN (${chunk.map(() => "?").join(", ")})`, [pubkey, ...UNSTORED_STATUS, ...chunk], false);
		for (const row of rows) here.add(String(row.hash));
	}

	const maxSize = Number(getConfig(req.hostname, ["media", "maxMBfilesize"])) * 1024 * 1024;
	const maxSats = getConfig(req.hostname, ["payments", "satoshi", "mediaMaxSatoshi"]);
	const quota = pubkey == getConfig(req.hostname, ["server", "pubkey"]) ? null : await getQuota(pubkey);
	return res.status(200).send({
		status: "success",
		files: hashes.filter(hash => !here.has(hash)).map(hash => ({ sha256: hash, sats: calculateSatoshi(req.hostname, "normal", files.get(hash) || 0, 0, maxSize, maxSats) })),
		room: quota ? Math.max(0, quota.limit - quota.used) : null,
		maxSize,
		perMinute: isModuleEnabled("security", "") ? Number(getConfig(null, ["security", "media", "maxUploadsMinute"])) || 0 : 0,
	});
};

export { downloadAccountEvents, importAccountEvents, missingAccountFiles };
