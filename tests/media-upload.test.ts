import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { beforeEach, describe, expect, test, vi } from "vitest";

// The upload, serve, list and delete controllers against a fake mediafiles table that
// understands their WHERE clauses, and real files. No server, database or Redis.
const h = vi.hoisted(() => ({
	rows: [] as any[], nextId: 1, dir: "", banned: new Set<string>(), cache: new Map<string, string>(),
	kind: 24242, pubkey: "", quota: false, used: 0,
	verdict: { allowed: true, reason: "", failed: false }, told: [] as any[],
	charges: false, pay: null as any, claim: null as any, back: null as any,
}));

const select = (table: string, where: string, values: any[], limit = "") => {
	if (table.trim() == "filetypes") {
		const types = [["image/png", "png", "image/webp", "webp"], ["image/webp", "webp", "image/webp", "webp"]]
			.map(t => ({ original_mime: t[0], original_extension: t[1], converted_mime: t[2], converted_extension: t[3] }));
		return where.includes("?") ? types.filter(t => values.includes(t.original_mime) || values.includes(t.original_extension)) : types;
	}
	if (table.trim() != "mediafiles") return [];
	const [filter, order = ""] = where.split(/ ORDER BY /i);
	let n = 0;
	const literal = (v: string) => v == "?" ? `v[${n++}]` : v;
	const js = filter
		.replace(/(\w+) NOT IN \(([^)]*)\)/gi, (_, c, list) => `!S([${list.split(",").map((x: string) => literal(x.trim())).join(",")}]).includes(String(r.${c}))`)
		.replace(/(\w+) IS NOT NULL/gi, "r.$1 != null").replace(/(\w+) IS NULL/gi, "r.$1 == null")
		.replace(/(\w+) LIKE \?/gi, () => { n++; return "false"; })
		.replace(/(^|[ (])(\w+) (=|<>) ('[^']*'|\?|\d+)/g, (_, pre, c, op, v) => `${pre}String(r.${c}) ${op == "=" ? "==" : "!="} String(${literal(v)})`)
		.replace(/ and /gi, " && ").replace(/ or /gi, " || ");
	// Placeholders inside NOT IN are numbered first above, so only one kind per query is supported.
	const match = new Function("r", "v", "S", `return ${js};`);
	const found = h.rows.filter(r => match(r, values, (list: any[]) => list.map(String)));
	const first = order.match(/^\((\w+) = \?\) DESC/i);
	const last = values[values.length - 1];
	found.sort((a, b) => (first ? Number(String(b[first[1]]) == String(last)) - Number(String(a[first[1]]) == String(last)) : 0) || (/id DESC/i.test(order) ? b.id - a.id : a.id - b.id));
	const max = limit.match(/LIMIT (\d+)/);
	return found.slice(0, max ? Number(max[1]) : undefined).map(r => ({ ...r }));
};

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../src/lib/redis/client.js", () => ({ initRedis: vi.fn(async () => ({
	get: async (k: string) => h.cache.get(k) ?? null, set: async (k: string, v: string) => { h.cache.set(k, v); return true; }, del: async () => true,
	delByFilenames: async (names: string[]) => { for (const k of [...h.cache.keys()]) if (names.some(n => k.includes(n))) h.cache.delete(k); return 0; },
})) }));
vi.mock("../src/lib/config/core.js", () => ({
	getConfig: (_host: string, keys: string[]) => ({
		"storage.type": "local", "storage.local.mediaPath": h.dir + "/", "storage.local.tempPath": h.dir + "/", "media.maxInputPixels": 1000000,
		"media.transform.enabled": true, "media.allowPublicUploads": true, "media.maxMBfilesize": 10, "server.pubkey": "server", "environment": "production",
		"media.quota.enabled": h.quota, "media.quota.anonymousGB": 1, "media.quota.registeredGB": 1, "media.quota.pricePerGbMonth": 1, "redis.expireTime": 300,
	} as any)[keys.join(".")] ?? (/width|height/.test(keys.join(".")) ? 640 : ""),
	isModuleEnabled: (name: string) => name == "media" || (name == "payments" && h.charges),
	initGlobalConfig: vi.fn(),
}));
vi.mock("../src/lib/authorization.js", () => ({ parseAuthHeader: async () => ({ status: "success", pubkey: h.pubkey, kind: h.kind, message: "", authkey: "" }), isPubkeyRegistered: async () => true, getNostrToken: () => "" }));
vi.mock("../src/lib/security/ips.js", () => ({ getClientInfo: () => ({ ip: "test" }), isIpAllowed: async () => ({ banned: false, ip: "test" }), addIpInfraction: vi.fn() }));
vi.mock("../src/lib/security/tor.js", () => ({ isTorExit: () => false }));
vi.mock("../src/lib/security/cfpurge.js", () => ({ getPurgeDomains: () => [], queueCloudflarePurge: vi.fn(), isCloudflarePurgeReady: () => false }));
vi.mock("../src/lib/security/banned.js", () => ({
	isEntityBanned: async (id: string, table: string) => h.banned.has(`${table}:${id}`),
	isAnyEntityBanned: async (list: any[]) => list.some(e => h.banned.has(`${e.table}:${e.id}`)),
}));
vi.mock("../src/lib/payments/core.js", () => ({ checkTransaction: (...a: any[]) => h.pay(...a), getUnpaidInvoices: async () => new Map(), quoteTransaction: vi.fn(), claimTransaction: vi.fn(async () => 0), claimPaidQuote: (...a: any[]) => h.claim(...a), returnToQuote: (...a: any[]) => h.back(...a), getSpendableBalance: vi.fn(), updateAccountId: vi.fn(), formatAccountNumber: vi.fn(), getBalance: vi.fn(), payFromBalance: vi.fn() }));
vi.mock("../src/lib/blossom/BUD07.js", () => ({ checkLightningProof: vi.fn() }));
vi.mock("../src/lib/blossom/BUD09.js", () => ({ isBUD09ReportValid: vi.fn(), saveBlobReport: vi.fn() }));
vi.mock("../src/lib/blossom/BUD13.js", () => ({ parseMirrorSources: vi.fn(), resolveAuthorSources: vi.fn() }));
vi.mock("../src/lib/audit/core.js", () => ({ logAuditEvent: vi.fn(async () => true) }));
vi.mock("../src/lib/moderation/core.js", () => ({ moderateFile: vi.fn(async () => true) }));
vi.mock("../src/lib/storage/remote.js", () => ({ saveRemoteFile: vi.fn(), getRemoteFile: vi.fn(), deleteRemoteFile: vi.fn() }));
vi.mock("../src/lib/plugins/core.js", () => ({ askPlugins: async () => h.verdict, tellPlugins: (...told: any[]) => { h.told.push(told); } }));
vi.mock("../src/lib/frontend.js", () => ({ setAuthCookie: vi.fn() }));
vi.mock("../src/lib/utils.js", async () => ({ ...(await vi.importActual<any>("../src/lib/utils.js")), getHostInfo: () => ({ url: "https://h", hostname: "h", fullHostname: "h" }) }));
vi.mock("../src/lib/database/core.js", () => ({
	connect: async () => ({ query: async () => [[]], end: () => undefined }),
	dbSelect: async (query: string) => query.includes("SUM(filesize)") ? String(h.used) : "",
	dbMultiSelect: async (_f: string[], table: string, where: string, values: any[], one = true, limit = "") => select(table, where, values, one ? "LIMIT 1" : limit),
	dbInsert: async (_table: string, fields: string[], values: any[]) => { const row: any = { id: h.nextId++, localPath: null, checked: 1 }; fields.forEach((f, i) => row[f] = values[i]); h.rows.push(row); return row.id; },
	dbUpdate: async (_table: string, fields: any, keys: string[], values: any[]) => { const found = h.rows.filter(r => keys.every((k, i) => String(r[k]) == String(values[i]))); found.forEach(r => Object.assign(r, fields)); return found.length > 0; },
	dbDelete: async (_table: string, keys: string[], values: any[]) => { const n = h.rows.length; h.rows = h.rows.filter(r => !keys.every((k, i) => String(r[k]) == String(values[i]))); return h.rows.length < n; },
	dbUpsert: vi.fn(),
}));

import sharp from "sharp";
import { Writable } from "stream";
import { deleteOwnFile, getMedia, getMediaList, headMedia, uploadBlossom, uploadNip96 } from "../src/controllers/media.js";

const A = "a".repeat(64);
const B = "b".repeat(64);
const sha = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");
const webp = async (color: string) => sharp({ create: { width: 48, height: 48, channels: 3, background: color } }).webp({ lossless: true }).toBuffer();

const answer = () => {
	const chunks: Buffer[] = [];
	const headers: Record<string, any> = {};
	let end: () => void;
	const done = new Promise<void>(resolve => { end = resolve; });
	const res: any = new Writable({ write(chunk, _e, next) { chunks.push(Buffer.from(chunk)); next(); }, final(next) { next(); end(); } });
	Object.assign(res, { locals: {}, statusCode: 200, headersSent: false, body: undefined,
		setHeader: (k: string, v: any) => { headers[k.toLowerCase()] = v; }, getHeader: (k: string) => headers[k.toLowerCase()], removeHeader: (k: string) => { delete headers[k.toLowerCase()]; } });
	res.set = res.header = res.setHeader;
	res.status = (code: number) => { res.statusCode = code; return res; };
	res.send = res.json = (body: any) => { res.body = body; end(); return res; };
	return { res, headers, done, bytes: () => Buffer.concat(chunks) };
};
const request = (method: string, url: string, extra: any = {}): any => ({ method, originalUrl: url, url, path: url.split("?")[0], hostname: "h", headers: {}, query: {}, params: {}, once: vi.fn(), on: vi.fn(), ...extra });
const file = (bytes: Buffer) => ({ fieldname: "file", originalname: "blob", mimetype: "image/webp", buffer: Buffer.from(bytes), size: bytes.length });

const put = async (who: string, url: string, bytes: Buffer) => {
	h.pubkey = who; h.kind = 24242;
	const a = answer();
	await uploadBlossom(request("PUT", url, { files: [file(bytes)] }), a.res, "v2");
	return a.res;
};
const post = async (who: string, bytes: Buffer) => {
	h.pubkey = who; h.kind = 27235;
	const a = answer();
	await uploadNip96(request("POST", "/api/v2/media", { files: [file(bytes)] }), a.res, "v2");
	await vi.waitFor(() => { if (h.rows.some(r => r.status == "processing")) throw new Error("still processing"); }, { timeout: 5000 });
	return a.res;
};
const get = async (url: string) => {
	const parts = url.split("?")[0].split("/").filter(p => p != "" && p != "media");
	const a = answer();
	await getMedia(request("GET", url, { params: parts.length > 1 ? { param1: parts[0], param2: parts[1] } : { param1: parts[0] } }), a.res, "v2");
	await a.done;
	return { status: a.res.statusCode, bytes: a.bytes(), headers: a.headers };
};
const head = async (url: string) => { const a = answer(); await headMedia(request("HEAD", url, { params: { sha: url.slice(1, 65) } }), a.res); return { status: a.res.statusCode, headers: a.headers }; };

beforeEach(() => {
	h.dir = fs.mkdtempSync(path.join(os.tmpdir(), "nc-upload-"));
	h.rows = []; h.banned.clear(); h.cache.clear(); h.quota = false; h.used = 0;
	h.verdict = { allowed: true, reason: "", failed: false }; h.told = [];
	h.charges = false; h.claim = vi.fn(async () => 0); h.back = vi.fn(async () => true);
	h.pay = vi.fn(async () => ({ paymentHash: "", isPaid: true, transactionid: 0, satoshi: 0 }));
});

describe("The untouched file and its converted version", () => {

	test("converted first: the hash gives the untouched bytes once they arrive, and both stay", async () => {
		const bytes = await webp("red");
		const hash = sha(bytes);
		await post(A, bytes);
		const converted = h.rows[0].hash;
		expect(converted).not.toBe(hash);
		expect(sha((await get(`/${hash}.webp`)).bytes)).toBe(converted);

		const uploaded = await put(B, "/upload", bytes);
		expect(uploaded.statusCode).toBe(201);
		expect(uploaded.body.sha256).toBe(hash);
		await new Promise(resolve => setTimeout(resolve, 10));

		expect(sha((await get(`/${hash}.webp`)).bytes)).toBe(hash);
		expect(sha((await get(`/${hash}`)).bytes)).toBe(hash);
		expect(sha((await get(`/${converted}.webp`)).bytes)).toBe(converted);
		expect(sha((await get(`/media/${A}/${h.rows[0].filename}`)).bytes)).toBe(converted);
		expect(Number((await head(`/${hash}`)).headers["content-length"])).toBe(bytes.length);
	});

	test("untouched first, by the same key: the converted one gets its own name and deletes leave the other", async () => {
		const bytes = await webp("green");
		const hash = sha(bytes);
		await put(A, "/upload/", bytes);
		await post(A, bytes);
		expect(h.rows.map(r => r.filename)).toEqual([`${hash}.webp`, `${hash}.c.webp`]);
		const converted = h.rows[1].hash;
		expect(sha((await get(`/${hash}.c.webp`)).bytes)).toBe(converted);

		expect((await deleteOwnFile(A, converted, "h", "test")).status).toBe("success");
		expect(sha((await get(`/${hash}`)).bytes)).toBe(hash);
	});

	test("a row whose stored bytes are others is not taken as the same file", async () => {
		const bytes = await webp("blue");
		const hash = sha(bytes);
		await put(A, "/upload", bytes);
		const stored = path.join(h.dir, h.rows[0].localPath, h.rows[0].filename);
		fs.writeFileSync(stored, "other bytes");
		await get(`/${hash}.webp`);
		expect((await put(B, "/upload", bytes)).statusCode).toBe(201);
		expect(h.rows[1].filename).toBe(`${hash}.o.webp`);
		await new Promise(resolve => setTimeout(resolve, 10));
		expect(sha((await get(`/${hash}.webp`)).bytes)).toBe(hash);
		expect(sha((await get(`/${hash}`)).bytes)).toBe(hash);
	});
});

describe("Deletes and uploads of the same file", () => {

	test("at once, whoever uploaded keeps the file", async () => {
		const bytes = await webp("red");
		await put(A, "/upload", bytes);
		for (let i = 0; i < 10; i++) {
			const [from, to] = i % 2 ? [B, A] : [A, B];
			const [uploaded] = await Promise.all([put(to, "/upload", bytes), deleteOwnFile(from, sha(bytes), "h", "test")]);
			expect([200, 201]).toContain(uploaded.statusCode);
			expect(h.rows.map(r => r.pubkey)).toEqual([to]);
			h.cache.clear();
			expect(sha((await get(`/${sha(bytes)}`)).bytes)).toBe(sha(bytes));
		}
	});
});

describe("Banned files", () => {

	test("every way of asking refuses, also through another uploader of the same bytes", async () => {
		const bytes = await webp("red");
		await post(A, bytes);
		const converted = h.rows[0].hash;
		const stored = fs.readFileSync(path.join(h.dir, h.rows[0].localPath, h.rows[0].filename));
		await put(B, "/upload", stored);
		h.cache.clear();
		h.banned.add(`mediafiles:${sha(bytes)}`);
		for (const url of [`/${converted}`, `/${converted}.webp`, `/${sha(bytes)}`]) {
			expect((await get(url)).status).toBe(403);
			expect((await head(url)).status).toBe(403);
		}
		expect((await get(`/media/${A}/${h.rows[0].filename}`)).status).toBe(451);
		expect((await get(`/media/${B}/${h.rows[1].filename}`)).status).toBe(451);
		expect((await get(`/media/${B}/${h.rows[1].filename}?w=200`)).status).toBe(451);
		expect((await put(B, "/upload", stored)).statusCode).toBe(403);
	});

	test("nor are they listed", async () => {
		const [one, two] = [await webp("red"), await webp("blue")];
		await put(A, "/upload", one);
		await put(A, "/upload", two);
		h.banned.add(`mediafiles:${h.rows[0].id}`);
		const a = answer();
		await getMediaList(request("GET", `/list/${A}`, { params: { pubkey: A }, headers: { authorization: "x" } }), a.res);
		expect(a.res.body.map((f: any) => f.sha256)).toEqual([sha(two)]);
	});
});

describe("Quota", () => {

	test("a full key can send again what it has, and nothing new", async () => {
		const bytes = await webp("red");
		await put(A, "/upload", bytes);
		h.quota = true;
		h.used = 1024 ** 3;
		expect((await put(A, "/upload", bytes)).statusCode).toBe(200);
		expect((await put(A, "/upload", await webp("blue"))).statusCode).toBe(413);
		expect(h.rows.length).toBe(1);
	});
});

describe("Plugins", () => {

	test("the uploader reads why one refused, and they hear of what was stored", async () => {
		const send = async (bytes: Buffer) => {
			h.pubkey = A; h.kind = 24242;
			const a = answer();
			await uploadBlossom(request("PUT", "/upload", { files: [file(bytes)] }), a.res, "v2");
			return [a.res.statusCode, a.headers["x-reason"], a.res.body?.message];
		};
		h.verdict = { allowed: false, reason: "only images up to 1 MB, se\u00f1or", failed: false };
		expect(await send(await webp("red"))).toEqual([403, "Only images up to 1 MB, se?or", "Only images up to 1 MB, se\u00f1or"]);
		// A plugin that failed is not the uploader's fault.
		h.verdict = { allowed: false, reason: "this server can't check it right now, try again later", failed: true };
		expect((await send(await webp("red")))[0]).toBe(503);
		expect([h.rows.length, h.told.length]).toEqual([0, 0]);

		h.verdict = { allowed: true, reason: "", failed: false };
		const bytes = await webp("red");
		expect((await send(bytes))[0]).toBe(201);
		expect(h.told).toEqual([["upload.after", "h", expect.objectContaining({ pubkey: A, hash: sha(bytes), mime: "image/webp", size: bytes.length, url: expect.stringContaining(sha(bytes)) })]]);
	});
});

describe("With a price", () => {

	test("a file stored for free stays free when it is sent again", async () => {
		const bytes = await webp("red");
		expect((await put(A, "/upload", bytes)).statusCode).toBe(201);
		h.charges = true;
		h.pay = vi.fn(async () => ({ paymentHash: "x", isPaid: false, transactionid: 9, satoshi: 10, paymentRequest: "lnbc" }));
		expect((await put(A, "/upload", bytes)).statusCode).toBe(200);
		expect(h.pay).not.toHaveBeenCalled();
		// Somebody else's copy has its own price.
		h.pay = vi.fn(async () => ({ paymentHash: "x", isPaid: true, transactionid: 9, satoshi: 10 }));
		await put(B, "/upload", bytes);
		expect(h.pay).toHaveBeenCalledTimes(1);
	});

	test("what was paid without its proof is found by the file and the key", async () => {
		h.charges = true;
		h.claim = vi.fn(async () => 7);
		const bytes = await webp("red");
		expect((await put(A, "/upload", bytes)).statusCode).toBe(201);
		expect(h.claim.mock.calls[0][0]).toBe(`Quote for: mediafiles:${sha(bytes)}:${A.slice(0, 16)}`);
		expect(h.pay.mock.calls[0][1]).toBe("7");
	});

	test("a file that could not be stored leaves its payment for the next try", async () => {
		h.charges = true;
		// The temporary file goes between the payment and the conversion.
		h.pay = vi.fn(async () => { fs.rmSync(h.dir, { recursive: true }); return { paymentHash: "x", isPaid: true, transactionid: 7, satoshi: 10 }; });
		const bytes = await webp("red");
		expect((await put(A, "/media", bytes)).statusCode).toBe(422);
		expect(h.back).toHaveBeenCalledWith(7, `Quote for: mediafiles:${sha(bytes)}:${A.slice(0, 16)}`);
		expect(h.rows).toHaveLength(0);
	});
});
