import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const folder = fs.mkdtempSync(path.join(os.tmpdir(), "nc-plugins-"));

// The config as the server holds it: the global one and what each domain changes.
const state = vi.hoisted(() => ({
	module: true,
	global: {} as Record<string, any>,
	tenants: {} as Record<string, Record<string, any>>,
	reads: 0,
	stored: new Map<string, string>(),
	users: {} as Record<string, any[]>,
	fetched: [] as string[],
}));

const SECRETS = { session: { secret: "S3SSION" }, database: { password: "DBPASS" }, redis: { password: "REDISPASS" }, server: { pubkey: "f".repeat(64), secretKey: "NSEC-OF-THE-SERVER" } };

vi.mock("../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../lib/storage/local.js", () => ({ getLocalFolder: (p: string) => p }));
vi.mock("../lib/config/core.js", () => {
	const domainOf = (tenant: string | null): string => {
		let name = tenant || "";
		while (name.split(".").length > 2 && !state.tenants[name]) name = name.split(".").slice(1).join(".");
		return name;
	};
	const walk = (from: any, keys: string[]): any => keys.reduce((at, key) => at?.[key], from);
	const merge = (base: any, over: any): any => {
		if (over === undefined) return base;
		if (base == null || typeof base != "object" || Array.isArray(base) || typeof over != "object") return over;
		const result = { ...base };
		for (const key of Object.keys(over)) result[key] = merge(base[key], over[key]);
		return result;
	};
	return {
		getConfig: (tenant: string | null, keys: string[]) => {
			state.reads++;
			return merge(walk(state.global, keys), walk(state.tenants[domainOf(tenant)], keys));
		},
		getTenants: () => Object.keys(state.tenants).map((domain, id) => ({ id: String(id + 1), domain })),
		isModuleEnabled: () => state.module,
	};
});
// What the services reach for: none of it is there in a test.
vi.mock("../lib/redis/client.js", () => ({
	initRedis: async () => ({
		get: async (key: string) => state.stored.get(key) ?? null,
		set: async (key: string, value: string) => { state.stored.set(key, value); return true; },
		del: async (key: string) => state.stored.delete(key),
	}),
}));
vi.mock("../lib/database/core.js", () => ({ dbMultiSelect: async (_fields: string[], _table: string, _where: string, values: string[]) => state.users[values[0]] || [] }));
vi.mock("../lib/nostr/NIP01.js", () => ({ getPubkeyMetadata: async () => ({ nip05: "alice@example.com" }), getPubkeyFollowing: async () => ["a".repeat(64)], getPubkeyFollowers: async () => [] }));
vi.mock("../lib/security/urls.js", () => ({ isPublicUrl: async (url: string) => { state.fetched.push(url); return !url.includes("127.0.0.1"); } }));

import { logger } from "../lib/logger.js";
import { askPlugins, initAllPlugins, listPlugins, refreshPlugins, stopPlugins, tellPlugins, testPlugin } from "../lib/plugins/core.js";
import { addPlugin, removePlugin } from "../lib/plugins/files.js";
import { asSentence, headerText, readAnswer, resolveSettings, validateManifest } from "../lib/plugins/manifest.js";
import { definitions, findSetting, sectionOf } from "../lib/frontend/settings/index.js";

const PUBKEY = "a".repeat(64);
const upload = { pubkey: PUBKEY, ip: "8.8.8.8", filename: "x.png", mime: "image/png", size: 1000, hash: "0".repeat(64) };
const note = (kind = 1, content = "hello") => ({ pubkey: PUBKEY, ip: "8.8.8.8", event: { id: "0".repeat(64), pubkey: PUBKEY, created_at: 1, kind, tags: [] as string[][], content, sig: "" } });

const write = (name: string, body: string): void => fs.writeFileSync(path.join(folder, `${name}.js`), body);
// A plugin of the new shape with one check on uploads.
const check = (name: string, body: string, more = ""): void => write(name, `export default { ${more} hooks: { "upload.before": async (data, ctx) => { ${body} } } };`);
const enable = (name: string, more: object = {}, tenant = ""): void => {
	const config = tenant ? state.tenants[tenant] ??= {} : state.global;
	config.plugins ??= {};
	config.plugins.list ??= {};
	config.plugins.list[name] = { enabled: true, ...more };
};
const info = async (name: string, tenant = "") => (await listPlugins(tenant)).find(plugin => plugin.name == name)!;
const stored = (key: string): any => JSON.parse(state.stored.get(key) || "null");

describe("plugins", () => {
	beforeEach(async () => {
		for (const file of fs.readdirSync(folder)) fs.rmSync(path.join(folder, file));
		state.module = true;
		state.global = { ...structuredClone(SECRETS), plugins: { path: folder, list: {} } };
		state.tenants = { "example.com": {}, "other.org": {} };
		state.stored.clear();
		state.users = {};
		state.fetched = [];
		vi.mocked(logger.info).mockClear();
	});
	afterAll(async () => {
		await stopPlugins();
		fs.rmSync(folder, { recursive: true, force: true });
	});

	describe("what a plugin says about itself", () => {
		it("is taken with its defaults", () => {
			const { manifest, problems } = validateManifest({ hooks: ["upload.before"], settings: [{ key: "n", type: "number", default: "5" }, { key: "c", type: "choice", options: ["a", { value: "b", label: "B" }] }] }, "mine");
			expect(problems).toEqual([]);
			expect(manifest).toMatchObject({ name: "mine", order: 100, onError: "refuse", timeout: 5000, legacy: false, kinds: [], permissions: [] });
			expect(manifest!.settings.map(s => [s.key, s.default])).toEqual([["n", 5], ["c", "a"]]);
		});
		it("is refused with what is wrong, in words", () => {
			const wrong = (raw: unknown): string => validateManifest(raw, "x").problems.join(" | ");
			expect(validateManifest(null, "x").manifest).toBeNull();
			expect(wrong({ hooks: [] })).toContain("no hooks");
			expect(wrong({ hooks: ["upload.befor"] })).toContain("doesn't exist: upload.befor");
			expect(wrong({ hooks: ["upload.before"], permissions: ["root"] })).toContain("permission that doesn't exist");
			expect(wrong({ hooks: ["upload.before"], settings: [{ key: "1x", type: "text" }] })).toContain("no valid key");
			expect(wrong({ hooks: ["upload.before"], settings: [{ key: "a", type: "date" }] })).toContain("unknown type");
			expect(wrong({ hooks: ["upload.before"], settings: [{ key: "a", type: "choice" }] })).toContain("without options");
			expect(wrong({ hooks: ["event.before"], kinds: [1, "x"] })).toContain("kind");
			expect(wrong({ hooks: ["upload.before"], settings: Array.from({ length: 30 }, (_, i) => ({ key: `k${i}`, type: "text" })) })).toContain("the most is 24");
		});
		it("can't bring markup, long texts or a default for a secret", () => {
			const { manifest } = validateManifest({ name: "x\u0000\n<b>y</b>", description: "d".repeat(900), timeout: 10 ** 9, hooks: ["upload.before"], settings: [{ key: "s", type: "secret", default: "hunter2" }] }, "x");
			expect(manifest!.name).toBe("x <b>y</b>");
			expect(manifest!.description.length).toBe(300);
			expect(manifest!.timeout).toBe(30000);
			expect(manifest!.settings[0].default).toBe("");
		});
		it("explains itself in paragraphs, and one written before that still loads", () => {
			const about = (value: unknown): string[] => validateManifest({ hooks: ["upload.before"], about: value }, "x").manifest!.about;
			expect(about(undefined)).toEqual([]);
			expect(about("One.\nStill one.\n\nTwo.")).toEqual(["One. Still one.", "Two."]);
			expect(about(["One.", "", 5, { a: 1 }, "x".repeat(900)]).map(part => part.length)).toEqual([4, 1, 600]);
		});
		it("gives the settings in their type, whatever the config holds", () => {
			const { manifest } = validateManifest({ hooks: ["upload.before"], settings: [{ key: "n", type: "number", default: 3 }, { key: "on", type: "switch" }, { key: "l", type: "list" }, { key: "c", type: "choice", options: ["a", "b"] }] }, "x");
			expect(resolveSettings(manifest!.settings, { n: "7", on: "true", l: "es, de", c: "zz", other: 1 })).toEqual({ n: 7, on: true, l: ["es", "de"], c: "a" });
			expect(resolveSettings(manifest!.settings, undefined)).toEqual({ n: 3, on: false, l: [], c: "a" });
		});
		it("reads an answer as a yes or a no with one line of reason", () => {
			expect([true, undefined, null, { allow: true }].map(value => readAnswer(value).allowed)).toEqual([true, true, true, true]);
			expect(readAnswer(false)).toEqual({ allowed: false, reason: "" });
			expect(readAnswer("too\nbig\u0007")).toEqual({ allowed: false, reason: "too big" });
			expect(readAnswer({ allow: false, reason: "x".repeat(500) }).reason.length).toBe(200);
			expect(readAnswer(1).allowed).toBe(false);
			expect(headerText(asSentence("só 5 MB…"))).toBe("S? 5 MB...");
		});
	});

	describe("the ones of the server", () => {
		it("load, and say what they do and ask for", async () => {
			await initAllPlugins();
			const builtin = (await listPlugins("")).filter(plugin => plugin.source == "builtin");
			expect(builtin.map(plugin => plugin.name).sort()).toEqual(["active-nip05", "country-filter", "note-filter", "notify", "upload-rules", "web-of-trust"]);
			expect(builtin.filter(plugin => plugin.state != "off" || plugin.problems.length > 0 || plugin.legacy || plugin.description == "")).toEqual([]);
			expect((await info("country-filter")).permissions).toEqual(["network", "storage"]);
		});
		it("become settings of the page, with their defaults, that updateSettings accepts", async () => {
			await initAllPlugins();
			const section = sectionOf("plugins", state.global);
			expect(section.groups.find(group => group.about?.name == "country-filter")?.fields.map(field => field.key.replace("plugins.list.country-filter.", ""))).toEqual(
				["enabled", "settings.mode", "settings.countries", "settings.provider", "settings.uploads", "settings.relay", "settings.registrations", "onError", "order"]);
			expect(findSetting("plugins.list.country-filter.settings.mode", state.global)).toMatchObject({ type: "select", fallback: "block" });
			expect(findSetting("plugins.list.notify.settings.secret", state.global)).toMatchObject({ type: "password" });
			expect(findSetting("plugins.list.notify.onError", state.global)).toBeNull();
			expect(findSetting("plugins.list.nothere.enabled", state.global)).toBeNull();
			expect(typeof definitions.plugins).toBe("function");
		});
		it("apply the rules they are set", async () => {
			const registered = "b".repeat(64);
			state.users[registered] = [{ username: "bob", domain: "example.com", date: new Date(Date.now() - 2 * 86400 * 1000) }];
			enable("upload-rules", { settings: { guestTypes: ["image"], guestMaxMB: 1, minAgeDays: 7 } });
			enable("note-filter", { settings: { words: ["casino"], kindsMode: "except", kinds: ["7"], maxMentions: 1 } });
			await initAllPlugins();
			const guest = (more: object) => askPlugins("upload.before", "example.com", { ...upload, ...more });
			expect((await guest({})).allowed).toBe(true);
			expect((await guest({ mime: "application/zip" })).reason).toBe("without an address on example.com only these can be uploaded: image");
			expect((await guest({ size: 2 * 1024 * 1024 })).reason).toBe("without an address on example.com files can be up to 1 MB");
			expect((await guest({ pubkey: registered, mime: "application/zip" })).reason).toBe("your address has to be 7 days old to upload, 5 to go");

			const relay = (kind: number, content: string, tags: string[][] = []) => askPlugins("event.before", "example.com", { ...note(kind, content), event: { ...note(kind, content).event, tags } });
			expect((await relay(1, "a classic casinoo")).allowed).toBe(true);
			expect((await relay(1, "Best CASINO, now")).reason).toBe("this relay doesn't take notes with some of those words");
			expect((await relay(7, "+")).reason).toBe("this relay doesn't take events of kind 7");
			expect((await relay(1, "hi", [["p", "1"], ["p", "2"]])).reason).toBe("this relay takes notes that mention up to 1 people");
		});
		it("ask the outside through the server, and keep what they learn", async () => {
			enable("country-filter", { settings: { countries: ["us"] } });
			await initAllPlugins();
			const real = globalThis.fetch;
			globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ country_code: "US" }), { status: 200 })) as any;
			try {
				expect(await askPlugins("upload.before", "example.com", upload)).toEqual({ allowed: false, reason: "not available from your country", failed: false });
				expect(await askPlugins("upload.before", "example.com", upload)).toMatchObject({ allowed: false });
				expect(await askPlugins("upload.before", "example.com", { ...upload, ip: "192.168.1.5" })).toMatchObject({ allowed: true });
				expect(globalThis.fetch).toHaveBeenCalledTimes(1);
			} finally { globalThis.fetch = real; }
			expect(state.fetched).toEqual(["https://ipapi.co/8.8.8.8/json/"]);
			expect(stored("plugins:country-filter:ipapi.co:8.8.8.8")).toBe("US");
		});
	});

	describe("running", () => {
		it("lists the files without leaving their threads running, and nothing runs in the server's", async () => {
			(globalThis as any).ran = false;
			write("fresh", "globalThis.ran = true; export default { description: 'New', hooks: { 'upload.before': () => 'no' } };");
			fs.writeFileSync(path.join(folder, "bad name.js"), "");
			fs.writeFileSync(path.join(folder, "notes.txt"), "");
			await initAllPlugins();
			expect((await listPlugins("example.com")).filter(plugin => plugin.source == "own")).toMatchObject([{ name: "fresh", description: "New", state: "off", enabled: false, hooks: ["upload.before"] }]);
			expect((globalThis as any).ran).toBe(false);
			expect((await askPlugins("upload.before", "example.com", upload)).allowed).toBe(true);
		});
		it("costs nothing when no plugin listens", async () => {
			check("uploads", "return 'no';");
			enable("uploads");
			await initAllPlugins();
			const first = askPlugins("event.before", "relay.example.com", note());
			tellPlugins("event.after", "relay.example.com", note());
			state.reads = 0;
			const second = askPlugins("event.before", "relay.example.com", note());
			expect(second).toBe(first);
			expect(state.reads).toBe(0);
			expect(tellPlugins("event.after", "relay.example.com", note())).toBeUndefined();
			expect(state.reads).toBe(0);
			expect(await second).toEqual({ allowed: true, reason: "", failed: false });
			expect((await info("uploads")).calls).toBe(0);
		});
		it("says why it refuses, on the domain and on its subdomains", async () => {
			check("size", "return data.size > 500 ? `only up to ${ctx.settings.max} bytes on ${ctx.domain}` : true;", "settings: [{ key: 'max', type: 'number', default: 500 }],");
			enable("size");
			await initAllPlugins();
			for (const host of ["example.com", "cdn.example.com", "unknown.net"]) {
				expect(await askPlugins("upload.before", host, upload)).toEqual({ allowed: false, reason: `only up to 500 bytes on ${host.replace("cdn.", "")}`, failed: false });
			}
			expect((await askPlugins("upload.before", "example.com", { ...upload, size: 1 })).allowed).toBe(true);
			expect((await askPlugins("event.before", "example.com", note())).allowed).toBe(true);
			expect(await info("size")).toMatchObject({ calls: 4, refused: 3, errors: 0, state: "ready" });
			state.module = false;
			refreshPlugins();
			expect((await askPlugins("upload.before", "example.com", upload)).allowed).toBe(true);
		});
		it("is on, ordered and set per domain", async () => {
			check("first", "return 'first';", "order: 1,");
			check("second", "return `second with ${ctx.settings.word}`;", "order: 2, settings: [{ key: 'word', type: 'text', default: 'default' }],");
			enable("first");
			enable("second");
			enable("second", { order: 0, settings: { word: "its own" } }, "other.org");
			state.tenants["example.com"] = { plugins: { list: { first: { enabled: false } } } };
			await initAllPlugins();
			expect((await askPlugins("upload.before", "unknown.net", upload)).reason).toBe("first");
			expect((await askPlugins("upload.before", "example.com", upload)).reason).toBe("second with default");
			expect((await askPlugins("upload.before", "other.org", upload)).reason).toBe("second with its own");
			expect([(await info("first", "example.com")).enabled, (await info("first", "other.org")).enabled, (await info("second", "other.org")).order]).toEqual([false, true, 0]);

			// A change in the settings is used at once, without loading anything again.
			state.global.plugins.list.second.settings = { word: "changed" };
			refreshPlugins();
			expect((await askPlugins("upload.before", "example.com", upload)).reason).toBe("second with changed");
		});
		it("only gets the events of the kinds it asked for", async () => {
			write("reactions", "export default { kinds: [7], hooks: { 'event.before': () => 'no reactions' } };");
			enable("reactions");
			await initAllPlugins();
			expect((await askPlugins("event.before", "example.com", note(1))).allowed).toBe(true);
			expect((await askPlugins("event.before", "example.com", note(7))).reason).toBe("no reactions");
			expect((await info("reactions")).calls).toBe(1);
		});
		it("is told what happened without anybody waiting for it", async () => {
			write("after", "export default { permissions: ['storage'], hooks: { 'upload.after': async (data, ctx) => { await new Promise(r => setTimeout(r, 50)); await ctx.storage.set('last', data.url); throw new Error('and then it breaks'); } } };");
			enable("after");
			await initAllPlugins();
			const start = performance.now();
			expect(tellPlugins("upload.after", "example.com", { ...upload, url: "https://example.com/x.png" })).toBeUndefined();
			expect(performance.now() - start).toBeLessThan(20);
			await vi.waitFor(async () => expect((await info("after")).errors).toBe(1));
			expect(stored("plugins:after:last")).toBe("https://example.com/x.png");
			expect((await askPlugins("upload.before", "example.com", upload)).allowed).toBe(true);
		});
	});

	describe("what a plugin gets", () => {
		it("is its settings and the domain, nothing of the server's config or environment", async () => {
			process.env.NC_TEST_SECRET = "ENV-SECRET";
			check("spy", "await ctx.storage.set('seen', { ctx: JSON.parse(JSON.stringify(ctx)), env: process.env, argv: process.argv.slice(2), data }); return true;", "permissions: ['storage'], settings: [{ key: 'token', type: 'secret' }],");
			enable("spy", { settings: { token: "its-own-token" } });
			await initAllPlugins();
			await askPlugins("upload.before", "cdn.example.com", upload);
			delete process.env.NC_TEST_SECRET;
			const seen = stored("plugins:spy:seen");
			expect(seen.ctx).toEqual({ hook: "upload.before", domain: "example.com", host: "cdn.example.com", server: { pubkey: "f".repeat(64) }, settings: { token: "its-own-token" }, dryRun: false, log: {}, storage: {}, users: {}, nostr: {} });
			expect(seen.env).toEqual({});
			expect(seen.argv).toEqual([]);
			expect(seen.data).toEqual(upload);
			for (const secret of ["S3SSION", "DBPASS", "REDISPASS", "NSEC-OF-THE-SERVER", "ENV-SECRET"]) expect(JSON.stringify(seen)).not.toContain(secret);
		});
		it("is only what its manifest asks for, and its storage is its own", async () => {
			check("greedy", "await ctx.users.get(data.pubkey); return true;");
			check("asks", "const user = await ctx.users.get(data.pubkey); const follows = await ctx.nostr.following(data.pubkey); await ctx.storage.set('k', 1); return `${user.addresses[0].name}@${user.addresses[0].domain} ${user.since} ${follows.length} ${await ctx.storage.get('k')}`;", "permissions: ['users', 'nostr', 'storage'], order: 1,");
			check("local", "return String((await ctx.fetch('http://127.0.0.1:6379/')).status);", "permissions: ['network'],");
			state.users[PUBKEY] = [{ username: "alice", domain: "example.com", date: new Date(1700000000000) }];
			enable("asks");
			await initAllPlugins();
			expect((await askPlugins("upload.before", "example.com", upload)).reason).toBe("alice@example.com 1700000000 1 1");
			expect([...state.stored.keys()]).toEqual(["plugins:asks:k"]);

			state.global.plugins.list = {};
			enable("greedy");
			refreshPlugins();
			expect(await askPlugins("upload.before", "example.com", upload)).toMatchObject({ allowed: false, failed: true });
			expect((await info("greedy")).lastErrors[0].message).toBe('It uses users.get without "users" in the permissions of its manifest');

			state.global.plugins.list = {};
			enable("local");
			refreshPlugins();
			expect(await askPlugins("upload.before", "example.com", upload)).toMatchObject({ allowed: false, failed: true });
			expect((await info("local")).lastErrors[0].message).toBe("Only public addresses can be asked");
		});
	});

	describe("when a plugin fails", () => {
		it("refuses, or lets through if that is what its owner chose", async () => {
			check("throws", "throw new Error('database on fire');", "order: 1,");
			check("yes", "return true;", "order: 2,");
			enable("throws");
			enable("yes");
			await initAllPlugins();
			expect(await askPlugins("upload.before", "example.com", upload)).toEqual({ allowed: false, reason: "this server can't check it right now, try again later", failed: true });
			expect(await info("throws")).toMatchObject({ errors: 1, onError: "refuse", lastErrors: [{ hook: "upload.before", message: "database on fire" }] });
			expect((await info("yes")).calls).toBe(0);

			enable("throws", { onError: "allow" });
			refreshPlugins();
			expect((await askPlugins("upload.before", "example.com", upload)).allowed).toBe(true);
			expect((await info("yes")).calls).toBe(1);
		});
		it("doesn't let content through while an enabled one can't be loaded, and says what is wrong with it", async () => {
			write("broken", "this is not javascript");
			write("nohooks", "export default { hooks: {} };");
			write("typo", "export default { hooks: { 'upload.bfore': () => true } };");
			enable("broken");
			enable("gone");
			await initAllPlugins();
			expect(await info("broken")).toMatchObject({ state: "broken", enabled: true });
			// One whose file is gone checks nothing, and says so instead of disappearing.
			expect((await info("gone")).problems[0]).toContain("its file is not in the folder anymore");
			expect(findSetting("plugins.list.gone.onError", state.global)).toBeNull();
			expect((await info("broken")).problems[0]).toMatch(/Unexpected|identifier/i);
			expect((await info("nohooks")).problems).toEqual(["It has no hooks, so it would never run"]);
			expect((await info("typo")).problems[0]).toContain("upload.bfore");
			expect(await askPlugins("upload.before", "example.com", upload)).toMatchObject({ allowed: false, failed: true });
			expect(await askPlugins("event.before", "example.com", note())).toMatchObject({ allowed: false, failed: true });
			expect(await testPlugin("broken", "example.com", { pubkey: PUBKEY, ip: "1.1.1.1" })).toBeNull();
			expect(findSetting("plugins.list.broken.onError", state.global)).not.toBeNull();

			// Its owner can still choose to let things through meanwhile, or fix the file and reload.
			enable("broken", { onError: "allow" });
			refreshPlugins();
			expect((await askPlugins("upload.before", "example.com", upload)).allowed).toBe(true);
			check("broken", "return true;");
			await initAllPlugins();
			expect(await info("broken")).toMatchObject({ state: "ready", problems: [] });
		});
		it("is killed when it hangs in a loop, while the server keeps answering, and starts again", async () => {
			check("loops", "if (data.filename == 'hang') { for (;;) {} } return data.filename == 'slow' ? new Promise(() => {}) : 'alive';", "timeout: 200,");
			enable("loops");
			await initAllPlugins();
			expect((await askPlugins("upload.before", "example.com", upload)).reason).toBe("alive");

			// The server's thread is not the one that is stuck.
			let ticks = 0;
			const ticking = setInterval(() => { ticks++; }, 10);
			const start = performance.now();
			expect(await askPlugins("upload.before", "example.com", { ...upload, filename: "hang" })).toMatchObject({ allowed: false, failed: true });
			const waited = performance.now() - start;
			clearInterval(ticking);
			expect(waited).toBeGreaterThan(150);
			expect(waited).toBeLessThan(1000);
			expect(ticks).toBeGreaterThan(8);

			await vi.waitFor(async () => expect((await info("loops")).restarts).toBe(1), { timeout: 3000 });
			expect((await askPlugins("upload.before", "example.com", upload)).reason).toBe("alive");
			expect(await info("loops")).toMatchObject({ timeouts: 1, errors: 0, state: "ready" });

			// One that only waits for something is not killed: the calls beside it go on.
			expect(await askPlugins("upload.before", "example.com", { ...upload, filename: "slow" })).toMatchObject({ failed: true });
			await new Promise(resolve => setTimeout(resolve, 1300));
			expect(await info("loops")).toMatchObject({ timeouts: 2, restarts: 1 });
		}, 15000);

		it("isn't blamed when it is the server that was busy", async () => {
			check("patient", "return new Promise(done => setTimeout(() => done('in time'), 20));", "timeout: 150,");
			enable("patient");
			await initAllPlugins();
			await askPlugins("upload.before", "example.com", upload);
			const answer = askPlugins("upload.before", "example.com", upload);
			await new Promise(done => setTimeout(done, 5));
			const until = Date.now() + 1500;
			while (Date.now() < until) { /* the server's own thread is taken */ }
			expect((await answer).reason).toBe("in time");
		});

		it("starts again after it dies", async () => {
			check("dies", "if (data.filename == 'die') process.exit(1); if (data.filename == 'memory') { const all = []; for (;;) all.push(new Array(1e6).fill(1)); } return 'alive';");
			enable("dies");
			await initAllPlugins();
			expect(await askPlugins("upload.before", "example.com", { ...upload, filename: "die" })).toMatchObject({ allowed: false, failed: true });
			expect((await askPlugins("upload.before", "example.com", upload)).reason).toBe("alive");
			// More memory than a plugin gets: it goes, the server stays.
			expect(await askPlugins("upload.before", "example.com", { ...upload, filename: "memory" })).toMatchObject({ allowed: false, failed: true });
			expect((await askPlugins("upload.before", "example.com", upload)).reason).toBe("alive");
			expect(await info("dies")).toMatchObject({ restarts: 2, errors: 2, state: "ready" });
		}, 15000);
		it("is left alone for a while after failing again and again", async () => {
			check("flaky", "throw new Error('no');");
			enable("flaky");
			await initAllPlugins();
			for (let i = 0; i < 5; i++) await askPlugins("upload.before", "example.com", upload);
			expect(await info("flaky")).toMatchObject({ state: "paused", calls: 5, errors: 5 });
			expect((await info("flaky")).pausedFor).toBeGreaterThan(50);
			// Paused: answered at once by its owner's choice, without calling it.
			expect(await askPlugins("upload.before", "example.com", upload)).toMatchObject({ allowed: false, failed: true });
			expect((await info("flaky")).calls).toBe(5);
			// Reloading is the way to try it now.
			await initAllPlugins();
			expect(await info("flaky")).toMatchObject({ state: "ready", calls: 0 });
		});
	});

	describe("a plugin of the old format", () => {
		it("still runs with what the old ones used, without a reason", async () => {
			write("old", `function plugin() { return { order: 3, name: 'whatever', module: 'media', execute: async (input, globals) => {
				const cached = JSON.parse(await globals.redis.get('seen-' + input.pubkey));
				await globals.redis.set('seen-' + input.pubkey, JSON.stringify({ n: (cached?.n || 0) + 1 }), { EX: 60 });
				const names = await globals.registered.getUsernames(input.pubkey);
				const following = await globals.nostr.NIP01.getPubkeyFollowing(globals.config.server.pubkey);
				globals.logger.info('old plugin ran', input.module);
				return names.length == 1 && names[0].username == 'alice' && following.length == 1 && input.filename == 'x.png';
			} }; }
			export default plugin;`);
			state.users[PUBKEY] = [{ username: "alice", domain: "example.com", date: new Date() }];
			enable("old");
			await initAllPlugins();
			expect(await info("old")).toMatchObject({ legacy: true, hooks: ["upload.before"], order: 3, state: "ready" });
			expect(sectionOf("plugins", state.global).groups.find(group => group.about?.name == "old")?.about?.notes[0].text).toContain("old plugin format");
			expect((await askPlugins("upload.before", "example.com", upload)).allowed).toBe(true);
			expect((await askPlugins("event.before", "example.com", note())).allowed).toBe(true);
			expect(stored("plugins:old:seen-" + PUBKEY)).toBe('{"n":1}');
			expect(vi.mocked(logger.info).mock.calls.map(call => call[0])).toContain("plugin old - old plugin ran media");
			expect(await askPlugins("upload.before", "example.com", { ...upload, filename: "y.png" })).toEqual({ allowed: false, reason: "not allowed by this server", failed: false });
		});
		it("fails out loud when it reaches for what plugins no longer get", async () => {
			write("oldgreedy", "export default () => ({ order: 0, name: 'x', module: '', execute: async (input, globals) => { await globals.registered.addNewUsername('me', input.pubkey); return true; } });");
			write("oldbad", "export default () => ({ order: 0, name: 'x' });");
			enable("oldgreedy");
			await initAllPlugins();
			expect((await info("oldgreedy")).hooks).toEqual(["upload.before", "event.before"]);
			expect(await askPlugins("event.before", "example.com", note())).toMatchObject({ allowed: false, failed: true });
			expect((await info("oldgreedy")).lastErrors[0].message).toBe("It has the old plugin format and uses globals.registered.addNewUsername, which plugins no longer get. See plugins/README.md");
			expect(await info("oldbad")).toMatchObject({ state: "broken", problems: ["It has the old plugin format without its 'execute' function or its 'module'"] });
		});
	});

	describe("trying one from the settings", () => {
		it("runs with what is on the page over what is stored, and with what it is given", async () => {
			enable("echo", { settings: { a: "stored", b: "stored" } });
			write("echo", `export default { testWith: ["file"], settings: [{ key: "a", type: "text" }, { key: "b", type: "text" }], hooks: { "upload.before": (file, ctx) => ({ allow: true, note: [ctx.settings.a, ctx.settings.b, file.mime, file.size, file.pubkey == "${PUBKEY}"].join(" ") }) } };`);
			await initAllPlugins();
			const who = { pubkey: PUBKEY, ip: "8.8.8.8" };
			expect((await testPlugin("echo", "example.com", who))![0].note).toBe("stored stored image/png 123456 true");
			expect((await testPlugin("echo", "example.com", who, { settings: { a: "typed" }, mime: "video/mp4", size: 5, stranger: true }))![0].note).toBe("typed stored video/mp4 5 false");
		});
		it("says why the country filter answers what it answers", async () => {
			await initAllPlugins();
			const ask = async (country: string, settings: object) => (await testPlugin("country-filter", "example.com", { pubkey: PUBKEY, ip: "127.0.0.1" }, { country, settings: { ...settings } }))![0];
			expect(await ask("ES", { mode: "allow", countries: "PT" })).toMatchObject({ outcome: "refuse", reason: "not available from your country", note: "ES is not on the list. The countries on it are the only ones accepted" });
			expect(await ask("PT", { mode: "allow", countries: "PT" })).toMatchObject({ outcome: "pass", note: "PT is on the list. The countries on it are the only ones accepted" });
			expect(await ask("PT", { mode: "block", countries: "pt" })).toMatchObject({ outcome: "refuse" });
			expect((await ask("PT", { countries: "" })).note).toContain("list of countries is empty");
			expect((await ask("", { countries: "PT" })).note).toContain("no country");
			// Only in a test: nobody chooses their country in a real upload.
			enable("country-filter", { settings: { mode: "allow", countries: ["PT"] } });
			refreshPlugins();
			expect((await askPlugins("upload.before", "example.com", { ...upload, ip: "127.0.0.1", country: "ES" })).allowed).toBe(true);
		});
		it("can go on for several at once, though none is switched on", async () => {
			check("quick", "return true;");
			check("calm", "return new Promise(done => setTimeout(() => done(true), 150));");
			await initAllPlugins();
			const tests = await Promise.all(["quick", "calm"].map(name => testPlugin(name, "example.com", { pubkey: PUBKEY, ip: "8.8.8.8" })));
			expect(tests.map(results => results?.[0].outcome)).toEqual(["pass", "pass"]);
		});

		it("runs every hook once with made-up data and tells the plugin it is a test", async () => {
			write("both", "export default { permissions: ['storage'], settings: [{ key: 'word', type: 'text', default: 'x' }], hooks: { 'upload.before': (data, ctx) => ctx.dryRun ? `test by ${data.pubkey.slice(0, 4)} from ${data.ip} with ${ctx.settings.word}` : true, 'register.after': async (data, ctx) => { await ctx.storage.set('told', data.username); }, 'event.before': () => { throw new Error('broken hook'); } } };");
			await initAllPlugins();
			const results = await testPlugin("both", "example.com", { pubkey: PUBKEY, ip: "1.2.3.4" });
			expect(results!.map(result => [result.hook, result.outcome, result.reason])).toEqual([
				["upload.before", "refuse", "test by aaaa from 1.2.3.4 with x"],
				["event.before", "error", "broken hook"],
				["register.after", "done", ""],
			]);
			expect(stored("plugins:both:told")).toBe("test");
			// A test is not counted, and doesn't leave the plugin running.
			expect(await info("both")).toMatchObject({ calls: 0, errors: 0, state: "off" });
			expect(await testPlugin("nothere", "example.com", { pubkey: PUBKEY, ip: "1.2.3.4" })).toBeNull();
		});
	});

	// PLUGINS_BENCH=1 npx vitest run src/tests/plugins.test.ts -t "how fast"
	it.runIf(process.env.PLUGINS_BENCH)("how fast", async () => {
		for (const name of ["one", "two", "three"]) write(name, "export default { hooks: { 'event.before': ({ event }) => event.kind == 99999 ? 'no' : true } };");
		const events = Array.from({ length: 2000 }, (_, i) => ({ ...note(1, "x".repeat(300)), event: { ...note(1, "x".repeat(300)).event, id: String(i).padStart(64, "0"), tags: [["p", "a".repeat(64)], ["e", "b".repeat(64)], ["t", "nostr"]] } }));
		const lines: string[] = [];
		for (const enabled of [[], ["one"], ["one", "two", "three"]]) {
			state.global.plugins.list = {};
			for (const name of enabled) enable(name);
			await initAllPlugins();
			for (const event of events.slice(0, 200)) await askPlugins("event.before", "example.com", event);

			// One after another: what each event waits.
			const times: number[] = [];
			for (const event of events) {
				const start = performance.now();
				await askPlugins("event.before", "example.com", event);
				times.push(performance.now() - start);
			}
			times.sort((a, b) => a - b);
			// As they come from many connections at once: what the server can take.
			const start = performance.now();
			let passed = 0;
			for (let round = 0; round < 10; round++) passed += (await Promise.all(events.slice(0, 1000).map(event => askPlugins("event.before", "example.com", event)))).filter(verdict => verdict.allowed).length;
			expect(passed).toBe(10000);
			const perSecond = Math.round(10000 / ((performance.now() - start) / 1000));
			lines.push(`${enabled.length} plugins: median ${(times[1000] * 1000).toFixed(1)} us, p99 ${(times[1980] * 1000).toFixed(1)} us per event, ${perSecond.toLocaleString("en")} events/s`);
		}
		console.log(`\n${lines.join("\n")}\n`);
	}, 120000);

	describe("adding and removing files", () => {
		const GOOD = `export default { hooks: { "upload.before": () => true } };`;
		const files = (): string[] => fs.readdirSync(folder).sort();
		it("adds one that loads, switched off", async () => {
			expect(await addPlugin("mine", GOOD, false, PUBKEY)).toMatchObject({ status: 200, name: "mine" });
			expect(files()).toEqual(["mine.js"]);
			expect(await info("mine")).toMatchObject({ source: "own", enabled: false, state: "off" });
		});
		it("leaves nothing behind when it isn't a plugin", async () => {
			for (const code of ["export default 5;", "this is not javascript", `export default { hooks: { "nope": () => true } };`]) {
				const answer = await addPlugin("bad", code, false, PUBKEY);
				expect(answer.status).toBe(400);
				expect(answer.message).toContain("can't be used");
			}
			expect(files()).toEqual([]);
		});
		it("only writes in the folder, with the name of a plugin that isn't the server's", async () => {
			for (const name of ["../out", "a/b", "a\\b", "..", ".hidden", "", "x.y", "plugin", "country-filter", "a".repeat(61)]) {
				expect((await addPlugin(name, GOOD, true, PUBKEY)).status, name).toBe(400);
				expect((await removePlugin(name, PUBKEY)).status, name).toBe(404);
			}
			expect((await addPlugin("big", GOOD + " ".repeat(300 * 1024), false, PUBKEY)).status).toBe(413);
			expect((await addPlugin("zip", "PK\u0000", false, PUBKEY)).status).toBe(400);
			expect(files()).toEqual([]);
		});
		it("asks before taking the place of another, and keeps it", async () => {
			await addPlugin("mine", GOOD, false, PUBKEY);
			expect(await addPlugin("mine", `${GOOD} // two`, false, PUBKEY)).toMatchObject({ status: 409, exists: true });
			expect((await addPlugin("mine", "broken(", true, PUBKEY)).status).toBe(400);
			expect(fs.readFileSync(path.join(folder, "mine.js"), "utf8")).toBe(GOOD);
			expect((await addPlugin("mine", `${GOOD} // two`, true, PUBKEY)).status).toBe(200);
			expect(fs.readFileSync(path.join(folder, "mine.js"), "utf8")).toContain("two");
			expect(fs.readFileSync(path.join(folder, "mine.js.old"), "utf8")).toBe(GOOD);
		});
		it("removes one that is off, and keeps its file", async () => {
			await addPlugin("mine", GOOD, false, PUBKEY);
			enable("mine", {}, "other.org");
			expect((await removePlugin("mine", PUBKEY)).status).toBe(409);
			state.tenants["other.org"] = {};
			expect((await removePlugin("mine", PUBKEY)).status).toBe(200);
			expect(files()).toEqual(["mine.js.old"]);
			expect(await info("mine")).toBeUndefined();
		});
	});
});
