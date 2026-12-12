import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// No live Cloudflare, database or Redis: config and storage are stubbed, fetch is mocked per test.
// vi.mock is hoisted above the imports, so what the mocks use is too.
const { settings, delByFilenames, dbMultiSelect } = vi.hoisted(() => ({
	settings: { enabled: true, apiToken: "token", accountId: "acc", listName: "nostrcheck_banned" } as Record<string, any>,
	delByFilenames: vi.fn(async (..._args: any[]): Promise<number> => 0),
	dbMultiSelect: vi.fn(async (..._args: any[]): Promise<any[]> => []),
}));

vi.mock("../lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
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
vi.mock("../lib/redis/client.js", () => ({ initRedis: vi.fn(async () => ({ delByFilenames })) }));
vi.mock("../lib/storage/local.js", () => ({ thumbnailWidths: [200, 400, 800] }));
vi.mock("../lib/diagnostics.js", () => ({ registerGauge: vi.fn() }));

import { checkCloudflarePurge, isCloudflarePurgeReady, getPurgeDomains, purgeZoneUrls } from "../lib/security/cloudflare.js";
import { cdnCacheValue, blobUrlVariants, purgeServedFiles, purgeUnservableByIds } from "../lib/servecache.js";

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

const purgeCalls = (fetchMock: any) => fetchMock.mock.calls.filter((call: any[]) => String(call[0]).includes("/purge_cache"));

const waitFor = async (check: () => boolean) => {
	for (let i = 0; i < 100 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
};

describe("CDN cache lifetime", () => {

	test("long edge TTL only when purge works", () => {
		expect(cdnCacheValue(3600, false)).toBe("public, max-age=3600");
		expect(cdnCacheValue(3600, true)).toBe("public, max-age=2592000");
		expect(cdnCacheValue(undefined, false)).toBe("public, max-age=3600");
		expect(cdnCacheValue("abc", true)).toBe("public, max-age=2592000");
		// 0 was already a year at the edge, and a longer setting stays as it is.
		expect(cdnCacheValue(0, false)).toBe("public, max-age=31536000, immutable");
		expect(cdnCacheValue(0, true)).toBe("public, max-age=31536000, immutable");
		expect(cdnCacheValue(5000000, true)).toBe("public, max-age=5000000");
	});
});

describe("Cloudflare purge readiness", () => {

	beforeEach(() => { settings.enabled = true; settings.apiToken = "token"; });
	afterEach(() => { vi.unstubAllGlobals(); });

	test("a token that can purge enables the long cache on the domain and its cdn host", async () => {
		const fetchMock = cloudflareFetch(() => json({ success: true, result: { id: "x" } }));
		vi.stubGlobal("fetch", fetchMock);
		const results = await checkCloudflarePurge();
		expect(results).toEqual([{ domain: "nostrcheck.me", cachePurge: "ok" }, { domain: "npubhaus.com", cachePurge: "ok" }]);
		expect(isCloudflarePurgeReady("nostrcheck.me")).toBe(true);
		expect(isCloudflarePurgeReady("cdn.npubhaus.com")).toBe(true);
		expect(isCloudflarePurgeReady("example.org")).toBe(false);
		expect(isCloudflarePurgeReady("localhost")).toBe(false);
		// The probe is a single URL of the zone.
		expect(JSON.parse(purgeCalls(fetchMock)[0][1].body)).toEqual({ files: ["https://nostrcheck.me/.well-known/nostrcheck-purge-check"] });
	});

	test("without the permission, or with the integration off, headers stay short", async () => {
		vi.stubGlobal("fetch", cloudflareFetch(() => json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 403)));
		const results = await checkCloudflarePurge();
		expect(results[0].cachePurge).toBe("HTTP 403 10000: Authentication error");
		expect(isCloudflarePurgeReady("nostrcheck.me")).toBe(false);
		expect(getPurgeDomains()).toEqual([]);

		vi.stubGlobal("fetch", cloudflareFetch(() => json({ success: true })));
		await checkCloudflarePurge();
		expect(isCloudflarePurgeReady("nostrcheck.me")).toBe(true);
		settings.enabled = false;
		expect(isCloudflarePurgeReady("nostrcheck.me")).toBe(false);
		expect(getPurgeDomains()).toEqual([]);
		settings.enabled = true;
		// Another token is unknown until checked again.
		settings.apiToken = "other";
		expect(isCloudflarePurgeReady("nostrcheck.me")).toBe(false);
	});
});

describe("Blob URL variants", () => {

	test("a transformed image: hash routes, owner routes, cdn host and thumbnails", () => {
		const urls = blobUrlVariants({ filename: `${H}.webp`, hash: H, original_hash: O, pubkey: P, mimetype: "image/webp" }, "nostrcheck.me", [P, "alice"]);
		for (const url of [
			`https://nostrcheck.me/${H}.webp`, `https://nostrcheck.me/${H}`, `https://nostrcheck.me/${O}`, `https://nostrcheck.me/${O}.webp`,
			`https://cdn.nostrcheck.me/${H}.webp`, `https://cdn.nostrcheck.me/${O}`,
			`https://nostrcheck.me/media/${H}.webp`, `https://nostrcheck.me/api/v2/media/${H}.webp`,
			`https://nostrcheck.me/media/${P}/${H}.webp`, `https://nostrcheck.me/api/v2/media/${P}/${O}`, `https://cdn.nostrcheck.me/${P}/${H}.webp`,
			`https://nostrcheck.me/${P}/${H}.webp`,
			`https://nostrcheck.me/media/alice/${H}.webp`, `https://cdn.nostrcheck.me/alice/${O}`,
			`https://nostrcheck.me/${H}.webp?w=400`, `https://cdn.nostrcheck.me/${H}.webp?w=200`, `https://nostrcheck.me/media/${P}/${H}.webp?w=800`,
		]) expect(urls).toContain(url);
		// The root route takes a hash only, and a username is never a root path.
		expect(urls).not.toContain(`https://nostrcheck.me/alice/${H}.webp`);
		expect(new Set(urls).size).toBe(urls.length);
		expect(urls.length).toBe(42);
	});

	test("a video gets no thumbnails; a legacy name no root route", () => {
		const video = blobUrlVariants({ filename: `${H}.mp4`, hash: H, original_hash: H, pubkey: P, mimetype: "video/mp4" }, "npubhaus.com", [P]);
		expect(video.some(url => url.includes("?w="))).toBe(false);
		expect(video).toContain(`https://cdn.npubhaus.com/${H}.mp4`);
		const legacy = blobUrlVariants({ filename: "avatar_old.png", pubkey: null }, "nostrcheck.me", []);
		expect(legacy).not.toContain("https://nostrcheck.me/avatar_old.png");
		expect(legacy).toContain("https://nostrcheck.me/media/avatar_old.png");
		expect(blobUrlVariants({ filename: "" }, "nostrcheck.me", [])).toEqual([]);
	});
});

describe("Purge batching and failures", () => {

	afterEach(() => { vi.unstubAllGlobals(); });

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
		const urls = Array.from({ length: 70 }, (_, i) => `https://nostrcheck.me/${i}`);
		const result = await purgeZoneUrls("token", "zone", urls);
		expect(result.failed.length).toBe(70);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});

describe("Stopped files leave the serve cache and the CDN", () => {

	beforeEach(() => { settings.enabled = true; settings.apiToken = "token"; delByFilenames.mockClear(); dbMultiSelect.mockReset(); dbMultiSelect.mockImplementation(async () => []); });
	afterEach(() => { vi.unstubAllGlobals(); });

	test("purge on: Redis first, then every variant in every zone", async () => {
		let ok = true;
		const fetchMock = cloudflareFetch(() => ok ? json({ success: true }) : json({ success: false }, 500));
		vi.stubGlobal("fetch", fetchMock);
		await checkCloudflarePurge();
		fetchMock.mockClear();

		dbMultiSelect.mockImplementation(async (fields: string[], table: string) => {
			if (table == "mediafiles") return [{ filename: `${H}.webp`, hash: H, original_hash: O, pubkey: P, mimetype: "image/webp" }];
			if (table == "registered" && fields.includes("username")) return [{ hex: P, username: "alice" }];
			return [];
		});
		await purgeServedFiles([`${H}.webp`]);
		expect(delByFilenames).toHaveBeenCalledWith([`${H}.webp`]);

		const sentTo = (zone: string) => purgeCalls(fetchMock).filter((call: any[]) => String(call[0]).includes(`/zones/${zone}/`)).flatMap((call: any[]) => JSON.parse(call[1].body).files);
		await waitFor(() => sentTo("zone-nostrcheck.me").length + sentTo("zone-npubhaus.com").length >= 84);
		// 42 variants of one file per zone, each zone its own calls (batch size may be 30 after the test above).
		expect(sentTo("zone-nostrcheck.me").length).toBe(42);
		expect(sentTo("zone-npubhaus.com").length).toBe(42);
		expect(sentTo("zone-nostrcheck.me")).toContain(`https://cdn.nostrcheck.me/${H}.webp`);
		expect(sentTo("zone-nostrcheck.me").every((url: string) => url.startsWith("https://nostrcheck.me/") || url.startsWith("https://cdn.nostrcheck.me/"))).toBe(true);
		expect(sentTo("zone-npubhaus.com")).toContain(`https://npubhaus.com/media/alice/${H}.webp`);
		ok = false;
	});

	test("a failing Cloudflare never breaks the caller", async () => {
		vi.stubGlobal("fetch", cloudflareFetch(() => json({ success: true })));
		await checkCloudflarePurge();
		vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
		dbMultiSelect.mockImplementation(async () => { throw new Error("db down"); });
		await expect(purgeServedFiles([{ filename: `${H}.webp`, pubkey: P }])).resolves.toBeUndefined();
		await expect(purgeUnservableByIds([1, 2])).resolves.toBeUndefined();
		delByFilenames.mockImplementationOnce(async () => { throw new Error("redis down"); });
		await expect(purgeServedFiles([`${H}.webp`])).resolves.toBeUndefined();
	});

	test("purge off: only the serve cache, no Cloudflare call and no lookup", async () => {
		settings.enabled = false;
		const fetchMock = vi.fn(async () => json({ success: true }));
		vi.stubGlobal("fetch", fetchMock);
		await purgeServedFiles([`${H}.webp`]);
		expect(delByFilenames).toHaveBeenCalledWith([`${H}.webp`]);
		await new Promise(resolve => setTimeout(resolve, 20));
		expect(fetchMock).not.toHaveBeenCalled();
		expect(dbMultiSelect).not.toHaveBeenCalled();
	});

	test("field changes purge only the rows that can no longer be served", async () => {
		settings.enabled = false;
		dbMultiSelect.mockImplementation(async () => [{ filename: `${H}.webp`, hash: H, original_hash: H, pubkey: P, mimetype: "image/webp" }]);
		await purgeUnservableByIds([3, "4", "x"]);
		const [, table, where, values] = dbMultiSelect.mock.calls[0];
		expect(table).toBe("mediafiles");
		expect(where).toBe("id IN (?,?) AND (active <> '1' OR (held = '1' AND checked <> '1'))");
		expect(values).toEqual([3, 4]);
		expect(delByFilenames).toHaveBeenCalledWith([`${H}.webp`]);
	});
});
