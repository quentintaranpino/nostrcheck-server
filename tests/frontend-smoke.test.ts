import { createHash } from "crypto";
import { describe, it, expect } from "vitest";
import http from "http";

// Smoke test for the public pages, against a live server like the rest of
// the suite. Grows with every phase of the frontend refactor.
//   SMOKE_BASE   where the server listens (default http://localhost:3000)
//   SMOKE_HOSTS  comma separated tenant hosts to ask for (default: the host in SMOKE_BASE)
const BASE = new URL(process.env.SMOKE_BASE || "http://localhost:3000");
const HOSTS = (process.env.SMOKE_HOSTS || BASE.hostname).split(",").map(h => h.trim()).filter(h => h != "");

// Pages on the v8 layout. They must not reference anything outside the host.
const V8_PAGES = ["/tools", "/tos", "/privacy", "/legal"];

interface Reply { status: number; headers: http.IncomingHttpHeaders; body: string }

// fetch() can't set Host, and the tenant is picked from it.
const get = (path: string, host: string): Promise<Reply> => {
	return new Promise((resolve, reject) => {
		const req = http.request({
			hostname: BASE.hostname,
			port: BASE.port || 80,
			path,
			method: "GET",
			headers: { "Host": host, "X-Forwarded-Proto": "https" },
		}, res => {
			let body = "";
			res.setEncoding("utf8");
			res.on("data", chunk => { body += chunk; });
			res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body }));
		});
		req.on("error", reject);
		req.end();
	});
};

// Every URL the document makes the browser fetch.
const fetchedUrls = (html: string): string[] => {
	const urls: string[] = [];
	for (const m of html.matchAll(/<(?:script|img|source|iframe)\b[^>]*?\ssrc="([^"]+)"/g)) urls.push(m[1]);
	for (const m of html.matchAll(/<link\b[^>]*?\srel="(?:stylesheet|modulepreload|preload|preconnect|dns-prefetch|icon|apple-touch-icon|manifest)"[^>]*?\shref="([^"]+)"/g)) urls.push(m[1]);
	for (const m of html.matchAll(/<use\b[^>]*?\shref="([^"]+)"/g)) urls.push(m[1]);
	return urls;
};

describe.each(HOSTS)("frontend smoke on %s", (host) => {

	// Under /static the server's own ones come first, whatever icon the domain has.
	it("the app icons of the manifest follow the domain", async () => {
		const { icons } = JSON.parse((await get("/site.webmanifest", host)).body);
		expect(icons).toHaveLength(3);
		for (const { src } of icons) {
			expect(src).toMatch(/^\/[a-z0-9-]+\.png/);
			expect((await get(src, host)).status).toBe(200);
		}
	});

	it.each(V8_PAGES)("%s renders on the v8 layout with the tenant's SEO", async (page) => {
		const res = await get(page, host);
		expect(res.status).toBe(200);

		const title = /<title>([^<]*)<\/title>/.exec(res.body)?.[1] || "";
		expect(title.trim()).not.toBe("");
		// The configured host, which on a local server isn't the one asked for.
		const canonical = /<link rel="canonical" href="https?:\/\/([^/"]+)([^"]*)">/.exec(res.body);
		expect(canonical?.[2]).toBe(page);
		if (host != "localhost") expect(canonical?.[1]).toBe(host);
		expect(/<meta property="og:url" content="https?:\/\/[^/"]+([^"]*)">/.exec(res.body)?.[1]).toBe(page);

		// Our own files only, and a policy that holds the browser to it.
		const policy = String(res.headers["content-security-policy"]);
		expect(policy).toMatch(/script-src 'self' 'sha256-[\w+/=]+'(;|$)/);
		const inline = [...res.body.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => createHash("sha256").update(m[1]).digest("base64"));
		for (const hash of inline) expect(policy).toContain(hash);
		expect(res.body).not.toMatch(/\son(click|load|error|change|submit)=/);
		const urls = fetchedUrls(res.body);
		expect(urls.length).toBeGreaterThan(0);
		expect(urls.filter(u => !u.startsWith("/") || u.startsWith("//"))).toEqual([]);
		expect(res.body).not.toMatch(/jsdelivr|cdnjs|unpkg|bootstrap\.|jquery/i);
		expect(urls.some(u => /^\/assets\/site-[A-Z0-9]+\.css$/.test(u))).toBe(true);
		expect(urls.some(u => /^\/assets\/base-[A-Z0-9]+\.js$/.test(u))).toBe(true);
	}, 20000);

	it("/tools carries the island and its assets resolve, cached as immutable", async () => {
		const res = await get("/tools", host);
		expect(res.body).toContain('data-island="tools"');
		const assets = fetchedUrls(res.body).map(u => u.split("#")[0]).filter(u => u.startsWith("/assets/"));
		expect(assets.length).toBeGreaterThan(3);
		for (const url of new Set(assets)) {
			const asset = await get(url, host);
			expect(asset.status, url).toBe(200);
			expect(String(asset.headers["cache-control"]), url).toContain("immutable");
		}
	}, 20000);

	it("theme.css gives the tenant its hue and an accent for each theme", async () => {
		const res = await get("/static/css/theme.css", host);
		expect(res.status).toBe(200);
		expect(res.body).toMatch(/:root \{ --hue: [\d.]+; --accent: #[0-9a-f]{6}; \}/);
		expect(res.body).toMatch(/html\[data-theme="light"\] \{ --accent: #[0-9a-f]{6}; \}/);
	}, 20000);

	it("/converter has one address for search engines, and takes to the tools", async () => {
		for (const path of ["/converter", "/converter/", "/api/v2/converter"]) {
			const res = await get(path, host);
			expect(res.status).toBe(200);
			expect(res.body).toMatch(/<link rel="canonical" href="[^"]+\/converter\/">/);
			expect(res.body).toContain("<h1>npub to hex converter</h1>");
			expect(res.body).toContain('href="/tools">Open Tools</a>');
		}
	}, 20000);

	it("the sitemap has the pages that are shown and the profiles with something in them", async () => {
		const res = await get("/sitemap.xml", host);
		expect(res.status).toBe(200);
		expect(res.body).toContain("/converter/</loc>");
		for (const [profile] of res.body.matchAll(/<url>(?:(?!<\/url>)[^])*\/u\/(?:(?!<\/url>)[^])*<\/url>/g)) expect(profile).toMatch(/<lastmod>\d{4}-\d\d-\d\d<\/lastmod>/);
	}, 20000);

});

it('the bar keeps the place of its logos and loads both with the page', async () => {
	const page = await (await fetch(new URL('/', BASE))).text();
	const logos = page.match(/<img class="nc-nav-logo[^>]*>/g) || [];
	expect(logos).toHaveLength(2);
	for (const logo of logos) {
		expect(logo).toMatch(/ width="[1-9]\d*" height="40"/);
		expect(logo).not.toContain('lazy');
	}
});

it('a visitor gets no cookies', async () => {
	for (const path of ['/', '/gallery', '/directory', '/relay', '/register', '/login', '/tools', '/documentation', '/privacy', '/theme.css']) {
		const reply = await fetch(new URL(path, BASE), { redirect: 'manual' });
		expect(reply.headers.getSetCookie(), path).toEqual([]);
	}
});
