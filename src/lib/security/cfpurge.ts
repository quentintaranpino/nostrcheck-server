import crypto from "crypto";

import { logger } from "../logger.js";
import { getConfig, getTenants } from "../config/core.js";
import { initRedis } from "../redis/client.js";
import { cloudflareRequest, getCloudflareSettings, getZoneId } from "./cloudflare.js";

/**
 * Cloudflare cache purge by URL. Blobs never change (the URL is their hash), so the
 * edge can keep them for a month, but only where a ban or delete takes them out at
 * once: a domain whose zone this token can purge. A purge that is lost leaves a
 * banned blob at the edge for that month, so the queue lives in Redis (outside the
 * namespace flushed at startup), one process drains it under a lease, and nothing
 * leaves it until Cloudflare confirms or the edge copy has expired anyway.
 */

const redisCore = await initRedis(0, false);

// Free, Pro and Business plans take up to 100 URLs per call; 30 if Cloudflare refuses that.
const PURGE_BATCH = 100;
const PURGE_BATCH_SMALL = 30;
// Between calls: the account's API limit is 1200 requests per 5 minutes, the IP list shares it.
const PURGE_PACE = 300;
const PURGE_CHECK_EVERY = 60 * 60 * 1000;
// A readiness state nobody refreshed for this long counts as not purgeable.
const PURGE_STATE_MAX_AGE = 3 * 60 * 60 * 1000;
// Second pass, after in-flight responses and the Redis serve flag are gone.
const PURGE_REPEAT_AFTER = 10 * 60 * 1000;
// Failed batches wait 1 min, 2, 4... up to an hour. A domain that can't be purged, 10 min.
const PURGE_RETRY_FIRST = 60 * 1000;
const PURGE_RETRY_MAX = 60 * 60 * 1000;
const PURGE_WAIT_UNREADY = 10 * 60 * 1000;
// After this the edge copy has expired (30 day TTL): the URL is no longer worth keeping.
const PURGE_GIVE_UP = 31 * 24 * 60 * 60 * 1000;
const PURGE_MAX_QUEUED = 500000;
const PURGE_DRAIN_EVERY = 2000;
const PURGE_DRAIN_CHUNK = 1000;
// Any URL of the zone works as a probe: purging one that was never cached costs nothing.
const PURGE_PROBE_PATH = "/.well-known/nostrcheck-purge-check";

const LEASE_KEY = "cfpurge:lease";
const LEASE_TTL = 60;
const LEASE_EVERY = 20 * 1000;
const STATE_KEY = "cfpurge:ready";
const FAILURES_KEY = "cfpurge:failures";
const queueKey = (priority: number): string => `cfpurge:queue:${priority}`;

// 0: hash URLs of a CSAM ban, first of all. 1: bans. 2: deletes, deactivations, held files.
type PurgePriority = 0 | 1 | 2;
const PRIORITIES: PurgePriority[] = [0, 1, 2];

interface PurgeState { zoneId: string, ready: boolean, error: string, token: string, at: number }

// Served domain -> whether its zone can be purged. A copy of the Redis hash, so every
// process answers the same CDN-Cache-Control.
let purgeStates = new Map<string, PurgeState>();
const purgeWarned = new Map<string, string>();
const waitingLogged = new Map<string, number>();
const workerId = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
let leader = false;
let draining = false;
let checking = false;
let started = false;
let purgeBatch = PURGE_BATCH;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

// Stored next to the state instead of the token: tells a check made with another token.
const tokenFingerprint = (token: string): string => token ? crypto.createHash("sha256").update(token).digest("hex").slice(0, 16) : "";

// Main host and tenants: the domains whose zones the integration looks after.
const getServedDomains = (): string[] => {
	const domains = [String(getConfig(null, ["server", "host"]) || ""), ...getTenants().map(t => t.domain)];
	return [...new Set(domains.map(d => String(d || "").toLowerCase().trim()).filter(d => d.includes(".")))];
};

// The served domain a hostname belongs to (cdn.<domain>, <domain> or a subdomain), or "".
const getServedDomain = (hostname: string): string => {
	const host = String(hostname || "").toLowerCase().trim();
	let found = "";
	for (const domain of purgeStates.keys()) {
		if ((host == domain || host.endsWith("." + domain)) && domain.length > found.length) found = domain;
	}
	return found;
};

const isUsable = (state: PurgeState | undefined, fingerprint: string): boolean =>
	!!state && state.ready && state.zoneId != "" && state.token == fingerprint && Date.now() - state.at < PURGE_STATE_MAX_AGE;

/**
 * Whether blobs served on this hostname can go out with the long CDN cache: the
 * integration is on and the last check, made with the current token, could purge
 * the zone. Synchronous, from the shared state.
 * @param hostname - The request hostname.
 */
const isCloudflarePurgeReady = (hostname: string): boolean => {
	const settings = getCloudflareSettings();
	if (!settings.enabled || settings.apiToken == "") return false;
	return isUsable(purgeStates.get(getServedDomain(hostname)), tokenFingerprint(settings.apiToken));
};

/**
 * Served domains whose zone can be purged right now, without the cdn. prefix.
 */
const getPurgeDomains = (): string[] => {
	const settings = getCloudflareSettings();
	if (!settings.enabled || settings.apiToken == "") return [];
	const fingerprint = tokenFingerprint(settings.apiToken);
	return [...purgeStates.entries()].filter(([, state]) => isUsable(state, fingerprint)).map(([domain]) => domain);
};

// Reads the shared state into this process.
const loadPurgeStates = async (): Promise<void> => {
	const stored = await redisCore.durableHashGetAll(STATE_KEY);
	const states = new Map<string, PurgeState>();
	for (const [domain, value] of Object.entries(stored || {})) {
		try {
			const state = JSON.parse(value);
			states.set(domain, { zoneId: String(state.zoneId || ""), ready: state.ready == true, error: String(state.error || ""), token: String(state.token || ""), at: Number(state.at) || 0 });
		} catch { /* unreadable entry: that domain is not purgeable */ }
	}
	purgeStates = states;
};

// A change of state is logged once per domain, not on every check.
const notePurgeState = (domain: string, state: PurgeState): void => {
	const note = state.ready ? "ready" : state.error;
	if (purgeWarned.get(domain) == note) return;
	purgeWarned.set(domain, note);
	if (state.ready) logger.info(`checkCloudflarePurge - ${domain}: cache purge works, blobs get the long CDN cache`);
	else logger.warn(`checkCloudflarePurge - ${domain}: cache purge not available (${state.error}), blobs keep the short CDN cache. The token needs Zone > Zone > Read and Zone > Cache Purge > Purge`);
};

const savePurgeState = async (domain: string, state: PurgeState): Promise<void> => {
	purgeStates.set(domain, state);
	await redisCore.durableHashSet(STATE_KEY, { [domain]: JSON.stringify(state) });
	notePurgeState(domain, state);
};

/**
 * Checks, per served domain, that the token can purge its zone: finds the zone and
 * purges a probe URL. Writes the shared state every process reads.
 * @returns One line per domain: "ok" or the error.
 */
const checkCloudflarePurge = async (): Promise<{ domain: string, cachePurge: string }[]> => {

	const settings = getCloudflareSettings();
	if (!settings.enabled || settings.apiToken == "") return [];

	const fingerprint = tokenFingerprint(settings.apiToken);
	const domains = getServedDomains();
	const gone = [...purgeStates.keys()].filter(domain => !domains.includes(domain));
	if (gone.length > 0) await redisCore.durableHashDel(STATE_KEY, gone);
	for (const domain of gone) purgeStates.delete(domain);

	const results: { domain: string, cachePurge: string }[] = [];
	for (const domain of domains) {
		const state: PurgeState = { zoneId: "", ready: false, error: "", token: fingerprint, at: Date.now() };
		try {
			const zone = await getZoneId(settings.apiToken, domain);
			if (!zone.id) {
				state.error = zone.error;
			} else {
				state.zoneId = zone.id;
				const probe = await cloudflareRequest(settings.apiToken, "POST", `/zones/${zone.id}/purge_cache`, { files: [`https://${domain}${PURGE_PROBE_PATH}`] });
				state.ready = probe.success;
				state.error = probe.error;
			}
		} catch (error) {
			state.error = String(error);
		}
		// The zone stays known when the probe fails: queued URLs wait for it.
		const previous = purgeStates.get(domain);
		if (!state.zoneId && previous?.zoneId) state.zoneId = previous.zoneId;
		await savePurgeState(domain, state);
		results.push({ domain, cachePurge: state.ready ? "ok" : state.error });
	}
	return results;
};

const isAuthError = (error: string): boolean => error.startsWith("HTTP 401") || error.startsWith("HTTP 403") || error.includes("10000:");

/**
 * Purges URLs of one zone, in batches of the size the plan takes, paced.
 * @param apiToken - API token with Zone > Cache Purge > Purge.
 * @param zoneId - The zone of every URL.
 * @param urls - Full URLs, scheme and host included.
 * @returns The URLs that could not be purged and the last error.
 */
const purgeZoneUrls = async (apiToken: string, zoneId: string, urls: string[]): Promise<{ failed: string[], error: string }> => {

	const failed: string[] = [];
	let lastError = "";
	let i = 0;
	while (i < urls.length) {
		if (i > 0) await sleep(PURGE_PACE);
		const chunk = urls.slice(i, i + purgeBatch);
		const result = await cloudflareRequest(apiToken, "POST", `/zones/${zoneId}/purge_cache`, { files: chunk });
		if (result.success) {
			i += chunk.length;
			continue;
		}
		// Refused for its size: the same URLs again in batches of 30, from now on.
		if (result.error.startsWith("HTTP 400") && purgeBatch > PURGE_BATCH_SMALL) {
			logger.warn(`purgeZoneUrls - Cloudflare refused ${chunk.length} URLs in one call (${result.error}), trying ${PURGE_BATCH_SMALL}`);
			purgeBatch = PURGE_BATCH_SMALL;
			continue;
		}
		failed.push(...chunk);
		lastError = result.error;
		i += chunk.length;
		// Without permission the next batches fail the same way.
		if (isAuthError(result.error)) {
			failed.push(...urls.slice(i));
			break;
		}
	}
	return { failed, error: lastError };
};

// Queue members: "n <url>" for the first pass, "r <url>" for the second, so both can wait at once.
const memberUrl = (member: string): string => member.slice(2);

/**
 * Queues URLs for purging from the Cloudflare cache, durably, and a second pass
 * PURGE_REPEAT_AFTER later. Any process can queue; one drains. Never throws.
 * @param urls - Full URLs, scheme and host included.
 * @param priority - 0 for the hash URLs of a CSAM ban, 1 for bans, 2 for the rest.
 */
const queueCloudflarePurge = async (urls: string[], priority: PurgePriority = 2): Promise<void> => {
	try {
		if (urls.length == 0 || getPurgeDomains().length == 0) return;
		const queued = (await Promise.all(PRIORITIES.map(p => redisCore.durableZCard(queueKey(p))))).reduce((a, b) => a + b, 0);
		if (queued >= PURGE_MAX_QUEUED) logger.error(`queueCloudflarePurge - ${queued} URL(s) already queued, over ${PURGE_MAX_QUEUED}: queuing ${urls.length} more anyway, check the Cloudflare purge`);
		const now = Date.now();
		const expireTime = Number(getConfig(null, ["redis", "expireTime"])) || 0;
		const repeatAt = now + Math.max(PURGE_REPEAT_AFTER, (expireTime + 60) * 1000);
		const members = [...urls.map(url => ({ score: now, value: `n ${url}` })), ...urls.map(url => ({ score: repeatAt, value: `r ${url}` }))];
		if (!await redisCore.durableZAdd(queueKey(priority), members, true)) {
			logger.error(`queueCloudflarePurge - Cannot queue ${urls.length} URL(s) for the Cloudflare purge: Redis refused them, cached blobs may remain at the edge`);
			return;
		}
		if (leader) void drainPurgeQueue();
	} catch (error) {
		logger.error(`queueCloudflarePurge - Cannot queue ${urls.length} URL(s) for the Cloudflare purge: ${error}`);
	}
};

// Puts members back with their next due time, or drops them once their edge copy expired.
const rescheduleMembers = async (priority: PurgePriority, members: string[], delay: (attempts: number) => number, reason: string, domain: string): Promise<void> => {
	if (members.length == 0) return;
	const now = Date.now();
	const stored = await redisCore.durableHashGet(FAILURES_KEY, members);
	const keep: { score: number, value: string }[] = [];
	const failures: Record<string, string> = {};
	const expired: string[] = [];
	members.forEach((member, i) => {
		let record = { a: 0, t: now };
		try { if (stored[i]) record = JSON.parse(String(stored[i])); } catch { /* reset */ }
		record.a = (Number(record.a) || 0) + 1;
		record.t = Number(record.t) || now;
		if (now - record.t > PURGE_GIVE_UP) { expired.push(member); return; }
		failures[member] = JSON.stringify(record);
		keep.push({ score: now + delay(record.a), value: member });
	});
	await redisCore.durableZAdd(queueKey(priority), keep);
	await redisCore.durableHashSet(FAILURES_KEY, failures);
	if (expired.length > 0) {
		await redisCore.durableZRem(queueKey(priority), expired);
		await redisCore.durableHashDel(FAILURES_KEY, expired);
		logger.error(`drainPurgeQueue - ${expired.length} URL(s) of ${domain} dropped after failing for 31 days (${reason}); their edge copies have expired`);
	}
};

const retryDelay = (attempts: number): number => Math.min(PURGE_RETRY_MAX, PURGE_RETRY_FIRST * 2 ** Math.max(0, attempts - 1));

/**
 * One pass over the due URLs, highest priority first, grouped by zone. Only the
 * lease holder runs it. URLs that can't be purged now stay queued.
 * @returns The number of URLs purged.
 */
const drainPurgeQueue = async (): Promise<number> => {

	if (draining || !leader) return 0;
	draining = true;
	let purged = 0;

	try {
		const now = Date.now();
		const picked: { priority: PurgePriority, member: string }[] = [];
		for (const priority of PRIORITIES) {
			if (picked.length >= PURGE_DRAIN_CHUNK) break;
			const due = await redisCore.durableZDue(queueKey(priority), now, PURGE_DRAIN_CHUNK - picked.length);
			for (const member of due) picked.push({ priority, member });
		}
		if (picked.length == 0) return 0;

		const settings = getCloudflareSettings();
		const fingerprint = tokenFingerprint(settings.apiToken);
		const enabled = settings.enabled && settings.apiToken != "";

		// Per zone and priority, in priority order. A URL of a domain that can't be
		// purged now waits: its blobs may still be at the edge.
		const groups = new Map<string, { domain: string, zoneId: string, priority: PurgePriority, members: string[] }>();
		const waiting = new Map<string, { priority: PurgePriority, members: string[], domain: string, reason: string }>();
		for (const { priority, member } of picked) {
			let hostname = "";
			try { hostname = new URL(memberUrl(member)).hostname; } catch { /* malformed, never purgeable */ }
			const domain = getServedDomain(hostname) || hostname;
			const state = purgeStates.get(domain);
			if (!enabled || !isUsable(state, fingerprint)) {
				const reason = !enabled ? "the Cloudflare integration is off" : (state?.error || "zone not checked yet");
				const key = `${domain}:${priority}`;
				if (!waiting.has(key)) waiting.set(key, { priority, members: [], domain, reason });
				waiting.get(key)?.members.push(member);
				continue;
			}
			const key = `${state?.zoneId}:${priority}`;
			if (!groups.has(key)) groups.set(key, { domain, zoneId: String(state?.zoneId), priority, members: [] });
			groups.get(key)?.members.push(member);
		}

		for (const wait of waiting.values()) {
			await rescheduleMembers(wait.priority, wait.members, () => PURGE_WAIT_UNREADY, wait.reason, wait.domain);
			if (now - (waitingLogged.get(wait.domain) || 0) > PURGE_CHECK_EVERY) {
				waitingLogged.set(wait.domain, now);
				logger.error(`drainPurgeQueue - ${wait.members.length} URL(s) of ${wait.domain} kept queued, cache purge not possible (${wait.reason}): cached blobs may remain at the edge until it is`);
			}
		}

		for (const group of groups.values()) {
			if (!leader) break;
			const urls = group.members.map(memberUrl);
			const result = await purgeZoneUrls(settings.apiToken, group.zoneId, urls);
			const failedUrls = new Set(result.failed);
			const done = group.members.filter(member => !failedUrls.has(memberUrl(member)));
			const failed = group.members.filter(member => failedUrls.has(memberUrl(member)));
			await redisCore.durableZRem(queueKey(group.priority), done);
			await redisCore.durableHashDel(FAILURES_KEY, done);
			purged += done.length;
			if (done.length > 0) logger.debug(`drainPurgeQueue - ${done.length} URL(s) purged from Cloudflare in ${group.domain} (priority ${group.priority})`);
			if (failed.length == 0) continue;

			logger.error(`drainPurgeQueue - Cannot purge ${failed.length} URL(s) from Cloudflare in ${group.domain}: ${result.error}. Kept queued, cached blobs may remain at the edge until it works`);
			// Permission gone: the domain gets the short cache from now on, the URLs wait.
			if (isAuthError(result.error)) {
				const state = purgeStates.get(group.domain);
				if (state) await savePurgeState(group.domain, { ...state, ready: false, error: result.error, at: Date.now() });
			}
			await rescheduleMembers(group.priority, failed, retryDelay, result.error, group.domain);
		}
	} catch (error) {
		logger.error(`drainPurgeQueue - Cloudflare purge pass stopped: ${error}`);
	} finally {
		draining = false;
	}
	return purged;
};

// A check is due when a served domain has no state, the token changed or the last one is an hour old.
const needsCheck = (): boolean => {
	const settings = getCloudflareSettings();
	if (!settings.enabled || settings.apiToken == "") return false;
	const fingerprint = tokenFingerprint(settings.apiToken);
	return getServedDomains().some(domain => {
		const state = purgeStates.get(domain);
		return !state || state.token != fingerprint || Date.now() - state.at > PURGE_CHECK_EVERY;
	});
};

// Every process: refresh the shared state and try to hold the lease. The holder checks and drains.
const leaseTick = async (): Promise<void> => {
	try {
		const wasLeader = leader;
		leader = await redisCore.durableLease(LEASE_KEY, workerId, LEASE_TTL);
		if (leader && !wasLeader) logger.info(`leaseTick - Process ${workerId} drains the Cloudflare purge queue`);
		await loadPurgeStates();
		if (leader && !checking && needsCheck()) {
			checking = true;
			try { await checkCloudflarePurge(); } finally { checking = false; }
		}
	} catch (error) {
		logger.error(`leaseTick - Cloudflare purge lease failed: ${error}`);
	}
};

/**
 * Starts the purge machinery in this process: shared state, lease and drain.
 * Queued URLs from before a restart are picked up by whichever process holds the lease.
 */
const startCloudflarePurge = (): void => {
	if (started) return;
	started = true;
	void leaseTick().then(() => drainPurgeQueue());
	setInterval(() => { void leaseTick(); }, LEASE_EVERY).unref();
	setInterval(() => { void drainPurgeQueue(); }, PURGE_DRAIN_EVERY).unref();
};

// For tests: hold or drop the lease without Redis timers.
const setPurgeLeader = (value: boolean): void => { leader = value; };

export type { PurgePriority };
export { isCloudflarePurgeReady, getPurgeDomains, checkCloudflarePurge, queueCloudflarePurge, drainPurgeQueue, purgeZoneUrls,
		loadPurgeStates, leaseTick, startCloudflarePurge, setPurgeLeader };
