import { isIP } from "net";

import { connect, dbMultiSelect } from "../database/core.js";
import { logger } from "../logger.js";
import { getConfig, isModuleEnabled } from "../config/core.js";
import { registerGauge } from "../diagnostics.js";
import { isPrivateIPv4, isPrivateIPv6 } from "./urls.js";

/**
 * Mirrors the active IP bans into a Cloudflare account IP list, so a WAF rule
 * (`ip.src in $<listName>`, action Block) stops them at the edge and they never
 * reach Node. The `banned` table stays the source of truth: everything here is
 * fire-and-forget, a Cloudflare failure is logged and the in-app ban still holds.
 *
 * Cloudflare allows one pending bulk operation per account, so every write goes
 * through a single worker that waits for each operation to finish before the next.
 */

const API_BASE = "https://api.cloudflare.com/client/v4";
// Free, Pro and Business plans share 10,000 items across all custom lists.
const MAX_ITEMS = 10000;
const ITEM_COMMENT = "nostrcheck-server ban";
const POLL_INTERVAL = 2000;
const POLL_TRIES = 150;
const REQUEST_TIMEOUT = 15000;
// A failed full sync is not retried on every ban: bans in between are covered by the next one.
const RETRY_AFTER = 10 * 60 * 1000;
// Drift (bans changed outside banEntity, items edited by hand) is fixed by a daily full sync.
const RESYNC_EVERY = 24 * 60 * 60 * 1000;

const pendingAdd = new Set<string>();
const pendingRemove = new Set<string>();
let fullSyncRequested = false;
let synced = false;
let lastSyncAt = 0;
let lastFailureAt = 0;
let running = false;
let listCache = { key: "", id: "" };
let listItems = 0;
let failures = 0;
let gaugesRegistered = false;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const getSettings = (): { enabled: boolean, apiToken: string, accountId: string, listName: string } => {
	const enabled = getConfig(null, ["security", "cloudflare", "enabled"]);
	return {
		enabled: (enabled == true || enabled == "true") && isModuleEnabled("security", ""),
		apiToken: String(getConfig(null, ["security", "cloudflare", "apiToken"]) || "").trim(),
		accountId: String(getConfig(null, ["security", "cloudflare", "accountId"]) || "").trim(),
		listName: String(getConfig(null, ["security", "cloudflare", "listName"]) || "nostrcheck_banned").trim(),
	};
};

/**
 * Normalises an address to the form Cloudflare stores, or "" when it must not be pushed.
 * IPv4-mapped IPv6 becomes IPv4 and IPv6 is compressed and lowercased, the same
 * form Cloudflare normalises to, so a search by address finds the item.
 * @param ip - Address as stored in the ips table.
 * @returns The address to send, or "" if it is invalid, private or reserved.
 */
const toCloudflareIp = (ip: string): string => {

	let address = String(ip || "").trim();
	if (address.toLowerCase().startsWith("::ffff:") && isIP(address.substring(7)) == 4) address = address.substring(7);

	const version = isIP(address);
	if (version == 4) return isPrivateIPv4(address) ? "" : address;
	if (version != 6) return "";

	// Zone ids (fe80::1%eth0) and the like don't parse: link-local anyway.
	try {
		address = new URL(`http://[${address}]`).hostname.slice(1, -1);
	} catch {
		return "";
	}
	return isPrivateIPv6(address) ? "" : address;
};

/**
 * Sends one request to the Cloudflare API.
 * @param apiToken - API token with Account Filter Lists: Edit.
 * @param method - HTTP method.
 * @param path - Path after /client/v4.
 * @param body - JSON body, if any.
 * @returns `{success, result, result_info, error}`. Never throws.
 */
const cloudflareRequest = async (apiToken: string, method: string, path: string, body?: unknown): Promise<{ success: boolean, result: any, result_info: any, error: string }> => {

	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			const response = await fetch(`${API_BASE}${path}`, {
				method: method,
				headers: { "Authorization": `Bearer ${apiToken}`, "Content-Type": "application/json" },
				body: body !== undefined ? JSON.stringify(body) : undefined,
				signal: AbortSignal.timeout(REQUEST_TIMEOUT),
			});

			// 429: another bulk operation still running, or the API rate limit. Wait and retry.
			if (response.status == 429 && attempt < 2) {
				await sleep(15000);
				continue;
			}

			const data: any = await response.json().catch(() => ({}));
			if (!response.ok || data.success != true) {
				const errors = Array.isArray(data.errors) ? data.errors.map((e: any) => `${e.code}: ${e.message}`).join(", ") : "";
				return { success: false, result: null, result_info: null, error: `HTTP ${response.status}${errors ? " " + errors : ""}` };
			}
			return { success: true, result: data.result, result_info: data.result_info, error: "" };
		} catch (error) {
			return { success: false, result: null, result_info: null, error: String(error) };
		}
	}
	return { success: false, result: null, result_info: null, error: "HTTP 429" };
};

// Item writes are asynchronous: the answer is an operation id to poll until it ends.
const waitOperation = async (apiToken: string, accountId: string, operationId: string): Promise<string> => {
	if (!operationId) return "missing operation id";
	for (let i = 0; i < POLL_TRIES; i++) {
		await sleep(POLL_INTERVAL);
		const status = await cloudflareRequest(apiToken, "GET", `/accounts/${accountId}/rules/lists/bulk_operations/${operationId}`);
		if (!status.success) return status.error;
		if (status.result?.status == "completed") return "";
		if (status.result?.status == "failed") return status.result?.error || "operation failed";
	}
	return `operation ${operationId} still pending after ${POLL_TRIES * POLL_INTERVAL / 1000}s`;
};

// Finds the list by name, created with kind "ip" when it doesn't exist.
const getListId = async (apiToken: string, accountId: string, listName: string): Promise<string> => {

	// Cloudflare's own rule for list names; checked here for a clearer log line.
	if (!/^[a-z0-9_]{1,50}$/.test(listName)) {
		logger.error(`getListId - Invalid Cloudflare list name: ${listName} (lowercase letters, numbers and underscores, up to 50)`);
		return "";
	}

	const cacheKey = `${accountId}:${listName}`;
	if (listCache.key == cacheKey && listCache.id) return listCache.id;

	const lists = await cloudflareRequest(apiToken, "GET", `/accounts/${accountId}/rules/lists`);
	if (!lists.success) {
		logger.error(`getListId - Cannot read Cloudflare lists: ${lists.error}`);
		return "";
	}

	const existing = (lists.result || []).find((list: any) => list.name == listName);
	if (existing) {
		if (existing.kind != "ip") {
			logger.error(`getListId - Cloudflare list ${listName} exists but its kind is ${existing.kind}, not ip`);
			return "";
		}
		listCache = { key: cacheKey, id: existing.id };
		listItems = Number(existing.num_items) || 0;
		return existing.id;
	}

	const created = await cloudflareRequest(apiToken, "POST", `/accounts/${accountId}/rules/lists`, {
		name: listName,
		kind: "ip",
		description: "IP bans synced by nostrcheck-server",
	});
	if (!created.success || !created.result?.id) {
		logger.error(`getListId - Cannot create Cloudflare list ${listName}: ${created.error}`);
		return "";
	}
	logger.info(`getListId - Cloudflare list ${listName} created. Add a WAF custom rule (ip.src in $${listName}, action Block) to enforce it`);
	listCache = { key: cacheKey, id: created.result.id };
	listItems = 0;
	return created.result.id;
};

// Item count for the memstats gauge, read back after each write.
const refreshListItems = async (apiToken: string, accountId: string, listId: string): Promise<void> => {
	const list = await cloudflareRequest(apiToken, "GET", `/accounts/${accountId}/rules/lists/${listId}`);
	if (list.success) listItems = Number(list.result?.num_items) || 0;
};

// Replaces the whole list with the active IP bans in the database.
const fullSync = async (apiToken: string, accountId: string, listId: string): Promise<boolean> => {

	// Straight to the pool: dbMultiSelect answers [] on error, and an empty
	// replace would wipe the list.
	let rows: any[] = [];
	try {
		const pool = await connect("cloudflare fullSync");
		const [result]: any = await pool.execute(
			"SELECT ips.ip AS ip FROM banned JOIN ips ON ips.id = banned.originid " +
			"WHERE banned.origintable = 'ips' AND banned.active = 1 AND ips.checked = 0 " +
			"ORDER BY banned.createddate DESC"
		);
		rows = result;
	} catch (error) {
		logger.error(`fullSync - Cannot read active IP bans: ${error}`);
		return false;
	}

	const addresses = [...new Set(rows.map(row => toCloudflareIp(row.ip)).filter(ip => ip != ""))];
	// Newest first, so the plan limit drops the oldest bans.
	if (addresses.length > MAX_ITEMS) {
		logger.warn(`fullSync - ${addresses.length} banned IPs, Cloudflare plans below Enterprise hold ${MAX_ITEMS}: pushing the newest`);
		addresses.length = MAX_ITEMS;
	}

	const replace = await cloudflareRequest(apiToken, "PUT", `/accounts/${accountId}/rules/lists/${listId}/items`,
		addresses.map(ip => ({ ip: ip, comment: ITEM_COMMENT })));
	if (!replace.success) {
		logger.error(`fullSync - Cannot replace Cloudflare list items: ${replace.error}`);
		return false;
	}

	const operationError = await waitOperation(apiToken, accountId, replace.result?.operation_id);
	if (operationError != "") {
		logger.error(`fullSync - Cloudflare replace operation failed: ${operationError}`);
		return false;
	}

	await refreshListItems(apiToken, accountId, listId);
	logger.info(`fullSync - Cloudflare list synced: ${addresses.length} banned IPs pushed (${rows.length} active IP bans) | items: ${listItems}`);
	return true;
};

// Adds banned IPs, skipping the trust-listed ones (checked = 1 bypasses bans in-app too).
const addItems = async (apiToken: string, accountId: string, listId: string, ips: string[]): Promise<boolean> => {

	const items = [];
	for (const ip of ips) {
		const row = await dbMultiSelect(["checked"], "ips", "ip = ?", [ip], true);
		if (row.length > 0 && row[0].checked == 1) continue;
		const address = toCloudflareIp(ip);
		if (address != "") items.push({ ip: address, comment: ITEM_COMMENT });
	}
	if (items.length == 0) return true;

	const added = await cloudflareRequest(apiToken, "POST", `/accounts/${accountId}/rules/lists/${listId}/items`, items);
	if (!added.success) {
		logger.error(`addItems - Cannot add ${items.length} IP(s) to the Cloudflare list: ${added.error}`);
		return false;
	}

	const operationError = await waitOperation(apiToken, accountId, added.result?.operation_id);
	if (operationError != "") {
		logger.error(`addItems - Cloudflare add operation failed: ${operationError}`);
		return false;
	}

	await refreshListItems(apiToken, accountId, listId);
	logger.info(`addItems - ${items.length} IP(s) added to the Cloudflare list: ${items.map(item => item.ip).join(", ")} | items: ${listItems}`);
	return true;
};

// Removes unbanned IPs. Deleting takes item ids, so each address is looked up first.
const removeItems = async (apiToken: string, accountId: string, listId: string, ips: string[]): Promise<boolean> => {

	const ids: string[] = [];
	for (const ip of ips) {
		const address = toCloudflareIp(ip);
		if (address == "") continue;
		// search matches items that start with the string: 1.2.3.4 also finds 1.2.3.45.
		const found = await cloudflareRequest(apiToken, "GET", `/accounts/${accountId}/rules/lists/${listId}/items?per_page=500&search=${encodeURIComponent(address)}`);
		if (!found.success) {
			logger.error(`removeItems - Cannot search ${address} in the Cloudflare list: ${found.error}`);
			return false;
		}
		for (const item of found.result || []) {
			if (item.ip == address) ids.push(item.id);
		}
	}
	if (ids.length == 0) return true;

	const removed = await cloudflareRequest(apiToken, "DELETE", `/accounts/${accountId}/rules/lists/${listId}/items`, { items: ids.map(id => ({ id: id })) });
	if (!removed.success) {
		logger.error(`removeItems - Cannot remove ${ids.length} item(s) from the Cloudflare list: ${removed.error}`);
		return false;
	}

	const operationError = await waitOperation(apiToken, accountId, removed.result?.operation_id);
	if (operationError != "") {
		logger.error(`removeItems - Cloudflare delete operation failed: ${operationError}`);
		return false;
	}

	await refreshListItems(apiToken, accountId, listId);
	logger.info(`removeItems - ${ids.length} IP(s) removed from the Cloudflare list: ${ips.join(", ")} | items: ${listItems}`);
	return true;
};

// The only writer. Pending adds and removes are batched, one operation each.
const processQueue = async (): Promise<void> => {

	if (running) return;
	running = true;

	try {
		while (fullSyncRequested || pendingAdd.size > 0 || pendingRemove.size > 0) {

			const settings = getSettings();
			if (!settings.enabled || settings.apiToken == "" || settings.accountId == "") {
				pendingAdd.clear();
				pendingRemove.clear();
				fullSyncRequested = false;
				break;
			}

			// Sizes logged by lib/diagnostics.ts, only once the feature is in use.
			if (!gaugesRegistered) {
				gaugesRegistered = true;
				registerGauge("cloudflare.listItems", () => listItems);
				registerGauge("cloudflare.pending", () => pendingAdd.size + pendingRemove.size);
				registerGauge("cloudflare.failures", () => failures);
			}

			// Until a full sync succeeds the list can't be trusted: it reconciles
			// everything, so pending changes are covered by it.
			if (!synced || fullSyncRequested) {
				if (!fullSyncRequested && Date.now() - lastFailureAt < RETRY_AFTER) {
					pendingAdd.clear();
					pendingRemove.clear();
					break;
				}
				fullSyncRequested = false;
				pendingAdd.clear();
				pendingRemove.clear();

				const listId = await getListId(settings.apiToken, settings.accountId, settings.listName);
				const ok = listId != "" && await fullSync(settings.apiToken, settings.accountId, listId);
				synced = ok;
				if (ok) {
					lastSyncAt = Date.now();
				} else {
					failures++;
					lastFailureAt = Date.now();
					// A cached id that went stale (list deleted by hand) is looked up again.
					listCache = { key: "", id: "" };
				}
				continue;
			}

			const listId = await getListId(settings.apiToken, settings.accountId, settings.listName);
			if (listId == "") {
				failures++;
				synced = false;
				lastFailureAt = Date.now();
				continue;
			}

			const adds = [...pendingAdd];
			pendingAdd.clear();
			if (adds.length > 0 && !await addItems(settings.apiToken, settings.accountId, listId, adds)) {
				failures++;
				synced = false;
				lastFailureAt = Date.now();
				listCache = { key: "", id: "" };
				continue;
			}

			const removes = [...pendingRemove];
			pendingRemove.clear();
			if (removes.length > 0 && !await removeItems(settings.apiToken, settings.accountId, listId, removes)) {
				failures++;
				synced = false;
				lastFailureAt = Date.now();
				listCache = { key: "", id: "" };
				continue;
			}
		}
	} catch (error) {
		failures++;
		synced = false;
		lastFailureAt = Date.now();
		logger.error(`processQueue - Cloudflare sync stopped: ${error}`);
	} finally {
		running = false;
	}
};

/**
 * Queues a banned IP for the Cloudflare list. Returns at once; never throws.
 * @param ip - The banned address, as stored in the ips table.
 */
const cloudflareBanIp = (ip: string): void => {
	if (!getSettings().enabled || toCloudflareIp(ip) == "") return;
	pendingRemove.delete(ip);
	pendingAdd.add(ip);
	processQueue();
};

/**
 * Queues an unbanned IP for removal from the Cloudflare list. Returns at once; never throws.
 * @param ip - The unbanned address, as stored in the ips table.
 */
const cloudflareUnbanIp = (ip: string): void => {
	if (!getSettings().enabled || toCloudflareIp(ip) == "") return;
	pendingAdd.delete(ip);
	pendingRemove.add(ip);
	processQueue();
};

/**
 * Replaces the Cloudflare list with the active IP bans in the database, in the
 * background. Called at startup, after the database is up; does nothing when
 * the feature is off.
 */
const syncCloudflareList = (): void => {
	if (!getSettings().enabled) return;
	fullSyncRequested = true;
	processQueue();
};

// Retries a failed sync and fixes drift once a day.
setInterval(() => {
	if (!getSettings().enabled) return;
	if (!synced || Date.now() - lastSyncAt > RESYNC_EVERY) syncCloudflareList();
}, 60 * 60 * 1000).unref();

const WAF_PHASE = "http_request_firewall_custom";
const BAN_RULE_REF = "nostrcheck_banned";
const RELAY_RULE_REF = "nostrcheck_relay";
// Relay clients can't answer a challenge: their traffic skips the rest of the custom rules,
// rate limiting, managed rules and the security level checks. Plans without some of
// these products reject them, so the next, smaller set is tried.
const RELAY_SKIP_PARAMETERS = [
	{ ruleset: "current", phases: ["http_ratelimit", "http_request_firewall_managed", "http_request_sbfm"], products: ["bic", "hot", "securityLevel", "uaBlock", "zoneLockdown"] },
	{ ruleset: "current", phases: ["http_ratelimit", "http_request_firewall_managed"], products: ["bic", "hot", "securityLevel", "uaBlock", "zoneLockdown"] },
	{ ruleset: "current", products: ["bic", "hot", "securityLevel", "uaBlock", "zoneLockdown"] },
	{ ruleset: "current" },
];

interface WafRuleResult {
	domain: string;
	banRule: string;
	relayRule: string;
	error: string;
}

// The zone of a domain: the domain itself or the nearest parent the account has.
const getZoneId = async (apiToken: string, domain: string): Promise<{ id: string, error: string }> => {
	const labels = domain.toLowerCase().split(".");
	for (let i = 0; i <= labels.length - 2; i++) {
		const name = labels.slice(i).join(".");
		const found = await cloudflareRequest(apiToken, "GET", `/zones?name=${encodeURIComponent(name)}`);
		if (!found.success) return { id: "", error: found.error };
		if (Array.isArray(found.result) && found.result.length > 0) return { id: String(found.result[0].id), error: "" };
	}
	return { id: "", error: "zone not found in this account" };
};

/**
 * Adds or fixes the two custom rules in one zone, one rule at a time, so the
 * zone's other rules are never rewritten: the banned list blocked first, then
 * the relay skip. A skip rule for the relay made by hand is kept as it is.
 */
const applyZoneRules = async (apiToken: string, zoneId: string, domain: string, listName: string): Promise<{ banRule: string, relayRule: string, error: string }> => {

	const banRule = {
		ref: BAN_RULE_REF,
		description: "nostrcheck-server: banned IPs",
		expression: `(ip.src in $${listName})`,
		action: "block",
		enabled: true,
	};
	const relayRule = {
		ref: RELAY_RULE_REF,
		description: "nostrcheck-server: relay clients skip challenges",
		// The root path too: wss://<host>/ is where most clients (and relay testers) connect,
		// on the main host, its tenants and cdn.<host>. Only WebSocket upgrades match.
		expression: `((http.host eq "relay.${domain}") or (http.request.uri.path eq "/") or starts_with(http.request.uri.path, "/relay") or starts_with(http.request.uri.path, "/api/v2/relay")) and any(lower(http.request.headers["upgrade"][*])[*] eq "websocket")`,
		action: "skip",
		enabled: true,
	};

	const entrypoint = await cloudflareRequest(apiToken, "GET", `/zones/${zoneId}/rulesets/phases/${WAF_PHASE}/entrypoint`);

	// No custom rules yet in this zone: the entrypoint is created with both.
	if (!entrypoint.success) {
		if (!entrypoint.error.startsWith("HTTP 404")) return { banRule: "", relayRule: "", error: entrypoint.error };
		let lastError = "";
		for (const parameters of RELAY_SKIP_PARAMETERS) {
			const created = await cloudflareRequest(apiToken, "PUT", `/zones/${zoneId}/rulesets/phases/${WAF_PHASE}/entrypoint`, {
				rules: [banRule, { ...relayRule, action_parameters: parameters }],
			});
			if (created.success) return { banRule: "created", relayRule: "created", error: "" };
			lastError = created.error;
		}
		return { banRule: "", relayRule: "", error: lastError };
	}

	const rulesetId = String(entrypoint.result?.id || "");
	const rules: any[] = Array.isArray(entrypoint.result?.rules) ? entrypoint.result.rules : [];
	const isOurs = (rule: any, ref: string, description: string): boolean => rule.ref == ref || rule.description == description;

	// Banned list: present, unchanged and first, or it is fixed.
	let banStatus = "ok";
	const banIndex = rules.findIndex(rule => isOurs(rule, BAN_RULE_REF, banRule.description));
	const existingBan = banIndex >= 0 ? rules[banIndex] : null;
	if (!existingBan) {
		const added = await cloudflareRequest(apiToken, "POST", `/zones/${zoneId}/rulesets/${rulesetId}/rules`, { ...banRule, position: { index: 1 } });
		if (!added.success) return { banRule: "", relayRule: "", error: added.error };
		banStatus = "created";
	} else if (banIndex != 0 || existingBan.expression != banRule.expression || existingBan.action != "block" || existingBan.enabled != true) {
		const { ref, ...fields } = banRule;
		const fixed = await cloudflareRequest(apiToken, "PATCH", `/zones/${zoneId}/rulesets/${rulesetId}/rules/${existingBan.id}`, { ...fields, position: { index: 1 } });
		if (!fixed.success) return { banRule: "", relayRule: "", error: fixed.error };
		banStatus = "updated";
	}

	// Relay: a skip rule that already covers it (ours or made by hand) stays.
	const handMade = rules.find(rule => rule.action == "skip" && !isOurs(rule, RELAY_RULE_REF, relayRule.description) && String(rule.expression || "").includes("relay"));
	if (handMade) return { banRule: banStatus, relayRule: "kept (existing rule)", error: "" };
	const existingRelay = rules.find(rule => isOurs(rule, RELAY_RULE_REF, relayRule.description));
	if (existingRelay && existingRelay.expression == relayRule.expression && existingRelay.enabled == true) return { banRule: banStatus, relayRule: "ok", error: "" };

	let lastError = "";
	for (const parameters of RELAY_SKIP_PARAMETERS) {
		const { ref, ...fields } = relayRule;
		const written = existingRelay
			? await cloudflareRequest(apiToken, "PATCH", `/zones/${zoneId}/rulesets/${rulesetId}/rules/${existingRelay.id}`, { ...fields, action_parameters: parameters, position: { index: 2 } })
			: await cloudflareRequest(apiToken, "POST", `/zones/${zoneId}/rulesets/${rulesetId}/rules`, { ...relayRule, action_parameters: parameters, position: { index: 2 } });
		if (written.success) return { banRule: banStatus, relayRule: existingRelay ? "updated" : "created", error: "" };
		lastError = written.error;
	}
	return { banRule: banStatus, relayRule: "", error: lastError };
};

/**
 * Creates or fixes the WAF custom rules in the zone of every served domain:
 * the banned IP list blocked first, then a skip so relay clients are never challenged.
 * Needs Zone > Zone > Read and Zone > Zone WAF > Edit on top of the list permission.
 * @param domains - Served domains (main host and tenants).
 * @returns One result per domain. Never throws.
 */
const applyCloudflareWafRules = async (domains: string[]): Promise<{ status: string, message: string, results: WafRuleResult[] }> => {

	const { apiToken, accountId, listName } = getSettings();
	if (!apiToken || !accountId) return { status: "error", message: "Set the Cloudflare account ID and API token first", results: [] };

	// The rule references the list by name: it must exist before the rule.
	const listId = await getListId(apiToken, accountId, listName);
	if (!listId) return { status: "error", message: `Cloudflare list ${listName} could not be found or created`, results: [] };

	const results: WafRuleResult[] = [];
	const seenZones = new Set<string>();
	for (const domain of [...new Set(domains.map(d => d.toLowerCase().trim()).filter(d => d.includes(".")))]) {
		const zone = await getZoneId(apiToken, domain);
		if (!zone.id) {
			results.push({ domain, banRule: "", relayRule: "", error: zone.error });
			continue;
		}
		if (seenZones.has(zone.id)) continue;
		seenZones.add(zone.id);
		const applied = await applyZoneRules(apiToken, zone.id, domain, listName);
		results.push({ domain, ...applied });
		if (applied.error) logger.warn(`applyCloudflareWafRules - ${domain}: ${applied.error}`);
		else logger.info(`applyCloudflareWafRules - ${domain}: banned rule ${applied.banRule}, relay rule ${applied.relayRule}`);
	}

	const failed = results.filter(r => r.error).length;
	return {
		status: failed == results.length && failed > 0 ? "error" : "success",
		message: failed == 0 ? `WAF rules ready on ${results.length} domain(s)` : `${results.length - failed} of ${results.length} domain(s) done`,
		results,
	};
};

export { cloudflareBanIp, cloudflareUnbanIp, syncCloudflareList, toCloudflareIp, cloudflareRequest, applyCloudflareWafRules,
		getSettings as getCloudflareSettings, getZoneId };
