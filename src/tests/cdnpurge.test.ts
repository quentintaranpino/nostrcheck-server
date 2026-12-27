import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// No live Cloudflare, database or Redis: config and storage are stubbed, Redis is an
// in-memory stand-in for the durable keys, fetch is mocked per test.
const { settings, fake, dbMultiSelect, logged } = vi.hoisted(() => {
	const z = new Map<string, Map<string, number>>();
	const h = new Map<string, Map<string, string>>();
	const kv = new Map<string, string>();
	const zs = (key: string) => { if (!z.has(key)) z.set(key, new Map()); return z.get(key) as Map<string, number>; };
	const hs = (key: string) => { if (!h.has(key)) h.set(key, new Map()); return h.get(key) as Map<string, string>; };
	return {
		settings: { enabled: true, apiToken: "token", accountId: "acc", listName: "nostrcheck_banned" } as Record<string, any>,
		dbMultiSelect: vi.fn(async (..._args: any[]): Promise<any[]> => []),
		logged: { error: [] as string[] },
		fake: {
			z, h, kv,
			reset: () => { z.clear(); h.clear(); kv.clear(); },
			client: {
				delByFilenames: vi.fn(async (..._args: any[]) => 0),
				durableZAdd: async (key: string, members: { score: number, value: string }[], onlyNew: boolean = false) => {
					for (const member of members) if (!(onlyNew && zs(key).has(member.value))) zs(key).set(member.value, member.score);
					return true;
				},
				durableZDue: async (key: string, max: number, count: number) =>
					[...zs(key).entries()].filter(([, score]) => score <= max).sort((a, b) => a[1] - b[1]).slice(0, count).map(([member]) => member),
				durableZRem: async (key: string, members: string[]) => { for (const member of members) zs(key).delete(member); return true; },
				durableZCard: async (key: string) => zs(key).size,
				durableHashGetAll: async (key: string) => Object.fromEntries(hs(key)),
				durableHashGet: async (key: string, fields: string[]) => fields.map(field => hs(key).get(field) ?? null),
				durableHashSet: async (key: string, fields: Record<string, string>) => { for (const [k, v] of Object.entries(fields)) hs(key).set(k, v); return true; },
				durableHashDel: async (key: string, fields: string[]) => { for (const field of fields) hs(key).delete(field); return true; },
				durableLease: async (key: string, owner: string) => {
					const holder = kv.get(key);
					if (!holder || holder == owner) { kv.set(key, owner); return true; }
					return false;
				},
			},
		},
	};
});

vi.mock("../lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn((message: string) => { logged.error.push(message); }) } }));
vi.mock("../lib/config/core.js", () => ({
	getConfig: (_domain: string | null, keys: string[]) => {
		if (keys[0] == "security" && keys[1] == "cloudflare") return settings[keys[2]];
		if (keys[0] == "server" && keys[1] == "host") return "nostrcheck.me";
		if (keys[0] == "redis" && keys[1] == "expireTime") return 300;
		return undefined;
	},
	getTenants: () => [{ id: "1", domain: "npubhaus.com" }],
	isModuleEnabled: () => true,
}));
vi.mock("../lib/database/core.js", () => ({ connect: vi.fn(), dbMultiSelect: (...args: any[]) => dbMultiSelect(...args) }));
vi.mock("../lib/redis/client.js", () => ({ initRedis: vi.fn(async () => fake.client) }));
vi.mock("../lib/storage/local.js", () => ({ thumbnailWidths: [200, 400, 800], thumbnailHeights: [320, 640] }));
vi.mock("../lib/diagnostics.js", () => ({ registerGauge: vi.fn() }));

import { checkCloudflarePurge, isCloudflarePurgeReady, getPurgeDomains, purgeZoneUrls, queueCloudflarePurge, drainPurgeQueue, loadPurgeStates, leaseTick, setPurgeLeader } from "../lib/security/cfpurge.js";
import { cdnCacheValue, blobUrlVariants, isPurgedForm, purgedNames, purgeServedFiles, purgeUnservableByIds } from "../lib/servecache.js";

const H = "a".repeat(64);
const O = "b".repeat(64);
const P = "c".repeat(64);

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

// Zone lookups answer with one zone per domain; purges with `purge`.
const cloudflareFetch = (purge: () => Response) => vi.fn(async (url: string, init: any) => {
	if (String(url).includes("/zones?name=")) {
		const name = decodeURIComponent(String(url).split("name=")[1]);
		return json({ success: true, result: [{ id: `zone-${name}` }] });
	}
	if (String(url).includes("/purge_cache") && init?.method == "POST") return purge();
	return json({ success: false, errors: [{ code: 7003, message: "unexpected" }] }, 404);
});

const purgeCalls = (fetchMock: any) => fetchMock.mock.calls.filter((call: any[]) => String(call[0]).includes("/purge_cache") && !String(call[1].body).includes("purge-check"));
const sentFiles = (fetchMock: any) => purgeCalls(fetchMock).flatMap((call: any[]) => JSON.parse(call[1].body).files);
const queued = (priority: number) => fake.z.get(`cfpurge:queue:${priority}`) || new Map<string, number>();

// Purge works on both domains; the state goes through the shared hash.
const makeReady = async () => {
	vi.stubGlobal("fetch", cloudflareFetch(() => json({ success: true })));
	await checkCloudflarePurge();
};

beforeEach(async () => {
	settings.enabled = true;
	settings.apiToken = "token";
	fake.reset();
	logged.error.length = 0;
	fake.client.delByFilenames.mockClear();
	dbMultiSelect.mockReset();
	dbMultiSelect.mockImplementation(async () => []);
	setPurgeLeader(false);
	await loadPurgeStates();
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("CDN cache lifetime", () => {

	test("long edge TTL only when purge works", () => {
		expect(cdnCacheValue(3600, false)).toBe("public, max-age=3600");
		expect(cdnCacheValue(3600, true)).toBe("public, max-age=2592000");
		expect(cdnCacheValue(undefined, false)).toBe("public, max-age=3600");
		// 0 was already a year at the edge, and a longer setting stays as it is.
		expect(cdnCacheValue(0, true)).toBe("public, max-age=31536000, immutable");
		expect(cdnCacheValue(5000000, true)).toBe("public, max-age=5000000");
	});

	test("only URL forms the purge sends qualify", () => {
		expect(isPurgedForm("nostrcheck.me", `/${H}.webp`, `/${H}.webp`)).toBe(true);
		expect(isPurgedForm("nostrcheck.me", `/${H}`, `/${H}`)).toBe(true);
		expect(isPurgedForm("nostrcheck.me", `/${P}/${H}.webp`, `/${P}/${H}.webp`)).toBe(true);
		expect(isPurgedForm("nostrcheck.me", `/media/${P}/legacy.png`, `/media/${P}/legacy.png`)).toBe(true);
		expect(isPurgedForm("cdn.nostrcheck.me", `/api/v2/media/${H}.webp`, `/${H}.webp`)).toBe(true);
		expect(isPurgedForm("cdn.nostrcheck.me", `/api/v2/media/${P}/${H}.webp`, `/${P}/${H}.webp`)).toBe(true);
		// Query strings, usernames, /api and /media/<name> keep the short cache.
		expect(isPurgedForm("nostrcheck.me", `/${H}.webp`, `/${H}.webp?nc=1`)).toBe(false);
		expect(isPurgedForm("nostrcheck.me", `/media/alice/${H}.webp`, `/media/alice/${H}.webp`)).toBe(false);
		expect(isPurgedForm("cdn.nostrcheck.me", `/api/v2/media/alice/${H}.webp`, `/alice/${H}.webp`)).toBe(false);
		expect(isPurgedForm("nostrcheck.me", `/api/v2/media/${H}.webp`, `/api/v2/media/${H}.webp`)).toBe(false);
		expect(isPurgedForm("nostrcheck.me", `/media/${H}.webp`, `/media/${H}.webp`)).toBe(false);
		expect(isPurgedForm("nostrcheck.me", `/${H.toUpperCase()}.webp`, `/${H.toUpperCase()}.webp`)).toBe(false);
	});

	test("names: another extension of the hash is not one of them", () => {
		const row = { filename: `${H}.webp`, hash: H, original_hash: O };
		expect(purgedNames(row, false).sort()).toEqual([H, `${H}.webp`, O, `${O}.webp`].sort());
		expect(purgedNames(row, true)).toEqual([`${H}.webp`, O]);
		expect(purgedNames(row, false)).not.toContain(`${H}.jpg`);
	});
});

describe("Blob URL variants", () => {

	test("a transformed image: hash routes apart, owner routes and thumbnails", () => {
		const urls = blobUrlVariants({ filename: `${H}.webp`, hash: H, original_hash: O, pubkey: P, mimetype: "image/webp" }, "nostrcheck.me");
		expect(urls.hash.sort()).toEqual([
			`https://nostrcheck.me/${H}.webp`, `https://nostrcheck.me/${H}`, `https://nostrcheck.me/${O}`, `https://nostrcheck.me/${O}.webp`,
			`https://cdn.nostrcheck.me/${H}.webp`, `https://cdn.nostrcheck.me/${H}`, `https://cdn.nostrcheck.me/${O}`, `https://cdn.nostrcheck.me/${O}.webp`,
		].sort());
		for (const url of [
			`https://nostrcheck.me/media/${P}/${H}.webp`, `https://cdn.nostrcheck.me/${P}/${O}`, `https://nostrcheck.me/${P}/${H}.webp`,
			`https://nostrcheck.me/${H}.webp?w=400`, `https://nostrcheck.me/media/${P}/${H}.webp?w=800`,
			`https://nostrcheck.me/${H}.webp?h=320`, `https://nostrcheck.me/media/${P}/${H}.webp?h=640`,
		]) expect(urls.rest).toContain(url);
		expect(urls.rest.length).toBe(16);
		// Every URL sent is one that can get the long cache.
		for (const url of [...urls.hash, ...urls.rest].filter(u => !u.includes("?"))) {
			const parsed = new URL(url);
			const requestPath = parsed.hostname.startsWith("cdn.") ? `/api/v2/media${parsed.pathname}` : parsed.pathname;
			expect(isPurgedForm(parsed.hostname, requestPath, parsed.pathname)).toBe(true);
		}
	});

	test("cdn prefix moves thumbnails; so does a video; a legacy name no root route", () => {
		const cdn = blobUrlVariants({ filename: `${H}.png`, hash: H, original_hash: H, pubkey: P, mimetype: "image/png" }, "nostrcheck.me", true);
		expect(cdn.rest).toContain(`https://cdn.nostrcheck.me/${H}.png?w=200`);
		expect(cdn.rest).toContain(`https://cdn.nostrcheck.me/${P}/${H}.png?w=400`);
		expect(cdn.rest).not.toContain(`https://nostrcheck.me/${H}.png?w=200`);
		const video = blobUrlVariants({ filename: `${H}.mp4`, hash: H, original_hash: H, pubkey: P, mimetype: "video/mp4" }, "npubhaus.com");
		expect(video.rest).toContain(`https://npubhaus.com/media/${P}/${H}.mp4?w=400`);
		expect(video.hash.length + video.rest.length).toBe(20);
		const legacy = blobUrlVariants({ filename: "old_upload.png", pubkey: null }, "nostrcheck.me");
		expect(legacy.hash).toEqual(["https://cdn.nostrcheck.me/old_upload.png"]);
	});
});

describe("Shared readiness and the lease", () => {

	test("a check is written to Redis and read back by any process", async () => {
		const fetchMock = cloudflareFetch(() => json({ success: true }));
		vi.stubGlobal("fetch", fetchMock);
		expect(await checkCloudflarePurge()).toEqual([{ domain: "nostrcheck.me", cachePurge: "ok" }, { domain: "npubhaus.com", cachePurge: "ok" }]);
		expect(fake.h.get("cfpurge:ready")?.size).toBe(2);
		expect(isCloudflarePurgeReady("cdn.npubhaus.com")).toBe(true);
		expect(isCloudflarePurgeReady("example.org")).toBe(false);

		// Another process marks a domain down: this one follows on its next load.
		const state = JSON.parse(String(fake.h.get("cfpurge:ready")?.get("nostrcheck.me")));
		fake.h.get("cfpurge:ready")?.set("nostrcheck.me", JSON.stringify({ ...state, ready: false, error: "HTTP 403" }));
		await loadPurgeStates();
		expect(isCloudflarePurgeReady("nostrcheck.me")).toBe(false);
		expect(getPurgeDomains()).toEqual(["npubhaus.com"]);
	});

	test("integration off, another token or a stale check: short cache", async () => {
		await makeReady();
		settings.enabled = false;
		expect(isCloudflarePurgeReady("nostrcheck.me")).toBe(false);
		settings.enabled = true;
		settings.apiToken = "other";
		expect(isCloudflarePurgeReady("nostrcheck.me")).toBe(false);
		settings.apiToken = "token";
		const state = JSON.parse(String(fake.h.get("cfpurge:ready")?.get("nostrcheck.me")));
		fake.h.get("cfpurge:ready")?.set("nostrcheck.me", JSON.stringify({ ...state, at: Date.now() - 4 * 60 * 60 * 1000 }));
		await loadPurgeStates();
		expect(isCloudflarePurgeReady("nostrcheck.me")).toBe(false);
	});

	test("without the permission the domain is not ready", async () => {
		vi.stubGlobal("fetch", cloudflareFetch(() => json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 403)));
		const results = await checkCloudflarePurge();
		expect(results[0].cachePurge).toBe("HTTP 403 10000: Authentication error");
		expect(getPurgeDomains()).toEqual([]);
	});

	test("only the lease holder drains", async () => {
		await makeReady();
		fake.kv.set("cfpurge:lease", "another-process");
		await leaseTick();
		await queueCloudflarePurge([`https://nostrcheck.me/${H}.webp`], 1);
		expect(await drainPurgeQueue()).toBe(0);
		expect(queued(1).size).toBe(2);
		fake.kv.delete("cfpurge:lease");
		await leaseTick();
		expect(await drainPurgeQueue()).toBe(1);
	});
});

describe("Durable queue", () => {

	test("first pass now, second pass later, both in Redis", async () => {
		await makeReady();
		const fetchMock = cloudflareFetch(() => json({ success: true }));
		vi.stubGlobal("fetch", fetchMock);
		await queueCloudflarePurge([`https://nostrcheck.me/${H}.webp`, `https://cdn.npubhaus.com/${H}.webp`], 1);
		expect([...queued(1).keys()].sort()).toEqual([`n https://cdn.npubhaus.com/${H}.webp`, `n https://nostrcheck.me/${H}.webp`, `r https://cdn.npubhaus.com/${H}.webp`, `r https://nostrcheck.me/${H}.webp`]);
		expect(Math.min(...[...queued(1).entries()].filter(([m]) => m.startsWith("r ")).map(([, score]) => score)) - Date.now()).toBeGreaterThan(9 * 60 * 1000);

		setPurgeLeader(true);
		expect(await drainPurgeQueue()).toBe(2);
		// One call per zone, the second pass still waiting.
		expect(purgeCalls(fetchMock).map((call: any[]) => String(call[0]).split("/zones/")[1])).toEqual(["zone-nostrcheck.me/purge_cache", "zone-npubhaus.com/purge_cache"]);
		expect([...queued(1).keys()].every(member => member.startsWith("r "))).toBe(true);
	});

	test("CSAM hash URLs go before bans, bans before the rest", async () => {
		await makeReady();
		const fetchMock = cloudflareFetch(() => json({ success: true }));
		vi.stubGlobal("fetch", fetchMock);
		await queueCloudflarePurge(["https://nostrcheck.me/deleted.png"], 2);
		await queueCloudflarePurge(["https://nostrcheck.me/banned.png"], 1);
		await queueCloudflarePurge([`https://nostrcheck.me/${H}.webp`], 0);
		setPurgeLeader(true);
		await drainPurgeQueue();
		expect(sentFiles(fetchMock)).toEqual([`https://nostrcheck.me/${H}.webp`, "https://nostrcheck.me/banned.png", "https://nostrcheck.me/deleted.png"]);
	});

	test("failures stay queued with a backoff and are logged, never dropped", async () => {
		await makeReady();
		vi.stubGlobal("fetch", cloudflareFetch(() => json({ success: false, errors: [{ code: 1100, message: "internal" }] }, 500)));
		await queueCloudflarePurge([`https://nostrcheck.me/${H}.webp`], 1);
		setPurgeLeader(true);
		expect(await drainPurgeQueue()).toBe(0);
		const score = queued(1).get(`n https://nostrcheck.me/${H}.webp`) || 0;
		expect(score).toBeGreaterThan(Date.now() + 50 * 1000);
		expect(JSON.parse(String(fake.h.get("cfpurge:failures")?.get(`n https://nostrcheck.me/${H}.webp`))).a).toBe(1);
		expect(logged.error.some(message => message.includes("Cannot purge 1 URL(s)") && message.includes("may remain at the edge"))).toBe(true);
	});

	test("lost permission: the domain goes short, its URLs wait", async () => {
		await makeReady();
		vi.stubGlobal("fetch", cloudflareFetch(() => json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 403)));
		await queueCloudflarePurge([`https://nostrcheck.me/${H}.webp`], 1);
		setPurgeLeader(true);
		await drainPurgeQueue();
		expect(isCloudflarePurgeReady("nostrcheck.me")).toBe(false);
		expect(queued(1).has(`n https://nostrcheck.me/${H}.webp`)).toBe(true);

		// Next due pass: not purgeable, kept for later and logged.
		queued(1).set(`n https://nostrcheck.me/${H}.webp`, 0);
		logged.error.length = 0;
		await drainPurgeQueue();
		expect(queued(1).has(`n https://nostrcheck.me/${H}.webp`)).toBe(true);
		expect(logged.error.some(message => message.includes("kept queued") && message.includes("may remain at the edge"))).toBe(true);
	});

	test("integration off: kept; after 31 days of failing: dropped and logged", async () => {
		await makeReady();
		await queueCloudflarePurge([`https://nostrcheck.me/${H}.webp`], 1);
		settings.enabled = false;
		setPurgeLeader(true);
		await drainPurgeQueue();
		expect(queued(1).has(`n https://nostrcheck.me/${H}.webp`)).toBe(true);

		fake.h.get("cfpurge:failures")?.set(`n https://nostrcheck.me/${H}.webp`, JSON.stringify({ a: 900, t: Date.now() - 32 * 24 * 60 * 60 * 1000 }));
		queued(1).set(`n https://nostrcheck.me/${H}.webp`, 0);
		logged.error.length = 0;
		await drainPurgeQueue();
		expect(queued(1).has(`n https://nostrcheck.me/${H}.webp`)).toBe(false);
		expect(logged.error.some(message => message.includes("dropped after failing for 31 days"))).toBe(true);
	});
});

describe("Purge batching", () => {

	test("URLs go in batches of 100, then 30 if Cloudflare refuses the size", async () => {
		const urls = Array.from({ length: 250 }, (_, i) => `https://nostrcheck.me/${i}`);
		const fetchMock = vi.fn(async () => json({ success: true }));
		vi.stubGlobal("fetch", fetchMock);
		expect(await purgeZoneUrls("token", "zone", urls)).toEqual({ failed: [], error: "" });
		expect(fetchMock.mock.calls.map((call: any[]) => JSON.parse(call[1].body).files.length)).toEqual([100, 100, 50]);

		const sized = vi.fn(async (_url: string, init: any) => JSON.parse(init.body).files.length > 30
			? json({ success: false, errors: [{ code: 1015, message: "too many files" }] }, 400)
			: json({ success: true }));
		vi.stubGlobal("fetch", sized);
		expect((await purgeZoneUrls("token", "zone", urls.slice(0, 70))).failed).toEqual([]);
		expect(sized.mock.calls.map((call: any[]) => JSON.parse(call[1].body).files.length)).toEqual([70, 30, 30, 10]);
	});

	test("an auth error stops the run and hands every URL back", async () => {
		const fetchMock = vi.fn(async () => json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 403));
		vi.stubGlobal("fetch", fetchMock);
		const result = await purgeZoneUrls("token", "zone", Array.from({ length: 70 }, (_, i) => `https://nostrcheck.me/${i}`));
		expect(result.failed.length).toBe(70);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});

describe("Stopped files leave the serve cache and the CDN", () => {

	test("CSAM: Redis first, hash URLs at priority 0, the rest at 1, every zone", async () => {
		await makeReady();
		dbMultiSelect.mockImplementation(async (_fields: string[], table: string) =>
			table == "mediafiles" ? [{ filename: `${H}.webp`, hash: H, original_hash: O, pubkey: P, mimetype: "image/webp" }] : []);
		await purgeServedFiles([`${H}.webp`], { priority: 1, csam: true });
		expect(fake.client.delByFilenames).toHaveBeenCalledWith([`${H}.webp`]);
		const first = [...queued(0).keys()].filter(member => member.startsWith("n "));
		const rest = [...queued(1).keys()].filter(member => member.startsWith("n "));
		expect(first.length).toBe(16);
		expect(first).toContain(`n https://cdn.npubhaus.com/${H}.webp`);
		expect(rest.length).toBe(32);
		expect(rest).toContain(`n https://nostrcheck.me/media/${P}/${H}.webp`);
	});

	test("purge off: only the serve cache, nothing queued and no lookup", async () => {
		settings.enabled = false;
		await purgeServedFiles([`${H}.webp`], { priority: 1, csam: true });
		expect(fake.client.delByFilenames).toHaveBeenCalledWith([`${H}.webp`]);
		expect(fake.z.size).toBe(0);
		expect(dbMultiSelect).not.toHaveBeenCalled();
	});

	test("a failing database or Redis never breaks the caller", async () => {
		await makeReady();
		dbMultiSelect.mockImplementation(async () => { throw new Error("db down"); });
		await expect(purgeServedFiles([`${H}.webp`])).resolves.toBeUndefined();
		await expect(purgeUnservableByIds([1, 2])).resolves.toBeUndefined();
		fake.client.delByFilenames.mockImplementationOnce(async () => { throw new Error("redis down"); });
		await expect(purgeServedFiles([{ filename: `${H}.webp`, pubkey: P }])).resolves.toBeUndefined();
	});

	test("field changes purge only the rows that can no longer be served", async () => {
		settings.enabled = false;
		dbMultiSelect.mockImplementation(async () => [{ filename: `${H}.webp`, hash: H, original_hash: H, pubkey: P, mimetype: "image/webp" }]);
		await purgeUnservableByIds([3, "4", "x"]);
		const [, table, where, values] = dbMultiSelect.mock.calls[0];
		expect(table).toBe("mediafiles");
		expect(where).toBe("id IN (?,?) AND (active <> '1' OR (held = '1' AND checked <> '1'))");
		expect(values).toEqual([3, 4]);
		expect(fake.client.delByFilenames).toHaveBeenCalledWith([`${H}.webp`]);
	});
});
