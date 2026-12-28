import fs from "fs";
import os from "os";
import path from "path";
import { beforeEach, describe, expect, test, vi } from "vitest";

// The processing queue against a fake mediafiles table and real temp files.
const h = vi.hoisted(() => ({
	rows: [] as any[],
	dir: "",
	saveOk: true,
	onUpdate: null as null | ((fields: any) => void),
}));

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../src/lib/redis/client.js", () => ({ initRedis: vi.fn(async () => ({})) }));
vi.mock("../src/lib/security/ips.js", () => ({ getClientInfo: () => ({ ip: "test" }) }));
vi.mock("../src/lib/moderation/core.js", () => ({ moderateFile: vi.fn(async () => true) }));
vi.mock("../src/lib/config/core.js", () => ({
	getConfig: (_tenant: string, keys: string[]) => {
		const key = keys.join(".");
		if (key == "storage.type") return "local";
		if (key == "storage.local.mediaPath" || key == "storage.local.tempPath") return h.dir + "/";
		if (key == "media.maxInputPixels") return 1000000;
		return 640;
	},
	isModuleEnabled: () => true,
	initGlobalConfig: vi.fn(),
}));
vi.mock("../src/lib/database/core.js", () => ({
	connect: vi.fn(),
	dbSelect: vi.fn(async (query: string, field: string, values: string[]) => {
		if (query.includes("COUNT")) return String(h.rows.filter(r => r.filename == values[0]).length);
		return h.rows.find(r => r.filename == values[0])?.[field] || "";
	}),
	dbMultiSelect: vi.fn(async (_fields: string[], table: string, where: string, values: any[]) => {
		if (table == "filetypes") return [{ original_mime: "image/png", converted_mime: "image/webp", original_extension: "png", converted_extension: "webp" }];
		if (where.startsWith("id = ?")) return h.rows.filter(r => r.id == values[0]);
		if (where.startsWith("(filename = ?")) return h.rows.filter(r => r.filename == values[0] && r.localPath);
		return h.rows.filter(r => r.filename == values[0]).sort((a, b) => Number(b.id == values[1]) - Number(a.id == values[1])).slice(0, 2);
	}),
	dbUpdate: vi.fn(async (_table: string, fields: any, keys: string[], values: any[]) => {
		const found = h.rows.filter(r => keys.every((key, i) => String(r[key]) == String(values[i])));
		found.forEach(r => Object.assign(r, fields));
		h.onUpdate?.(fields);
		return found.length > 0;
	}),
	dbDelete: vi.fn(async (_table: string, keys: string[], values: any[]) => {
		const before = h.rows.length;
		h.rows = h.rows.filter(r => !keys.every((key, i) => String(r[key]) == String(values[i])));
		return h.rows.length < before;
	}),
}));

import crypto from "crypto";
import sharp from "sharp";
import { getMediaQueue, getMediaDimensions, extractVideoFrames } from "../src/lib/media.js";
import { deleteStoredFile, pickStoredName } from "../src/lib/storage/core.js";
import { acquireLock } from "../src/lib/storage/locks.js";

const HASH = "a".repeat(64);

const job = (id: string, input: Buffer, overrides: any = {}): any => {
	const conversionInputPath = path.join(h.dir, `in-${id}`);
	fs.writeFileSync(conversionInputPath, input);
	return {
		req: { files: [{ originalname: "blob", mimetype: "", buffer: Buffer.alloc(0) }] },
		filedata: { fileid: id, filename: `${HASH}.webp`, originalhash: HASH, hash: "", pubkey: "p", media_type: "media", originalmime: "image/png",
			no_transform: false, conversionInputPath, conversionOutputPath: "", newFileDimensions: "", outputoptions: "", filesize: input.length, tenant: "", ...overrides },
	};
};
const row = (id: string, extra: any = {}) => ({ id, filename: `${HASH}.webp`, hash: "", original_hash: HASH, active: "1", status: "processing", localPath: null, filesize: 1, ...extra });
const png = (color: string) => sharp({ create: { width: 32, height: 32, channels: 3, background: color } }).png().toBuffer();
const storedFiles = () => fs.readdirSync(h.dir, { recursive: true }).map(String).filter(f => f.includes(path.sep) && f.includes(HASH));
const tempFiles = () => fs.readdirSync(h.dir).filter(f => /^(in|out)/.test(f));

beforeEach(() => {
	h.dir = fs.mkdtempSync(path.join(os.tmpdir(), "nc-media-"));
	h.rows = [];
	h.onUpdate = null;
});

describe("Failed uploads", () => {

	test("a file that can't be converted ends as an error, with no temp files", async () => {
		h.rows = [row("1")];
		const t = job("1", Buffer.from("not an image"));
		await expect(getMediaQueue(t.filedata).push(t)).rejects.toThrow();
		expect(h.rows[0]).toMatchObject({ status: "error", active: "0" });
		expect(tempFiles()).toEqual([]);
		expect(storedFiles()).toEqual([]);
	});

	test("one hidden while it was processed stays hidden", async () => {
		h.rows = [row("1", { active: "0" })];
		const t = job("1", Buffer.from("not an image"));
		await expect(getMediaQueue(t.filedata).push(t)).rejects.toThrow();
		expect(h.rows[0]).toMatchObject({ status: "hidden", active: "0" });
	});

	test("success comes after the file is stored", async () => {
		h.rows = [row("1")];
		const t = job("1", await png("red"));
		let storedBefore = false;
		h.onUpdate = fields => { if (fields.status == "success") storedBefore = storedFiles().length == 1; };
		await getMediaQueue(t.filedata).push(t);
		expect(storedBefore).toBe(true);
		const [name] = storedFiles();
		const bytes = fs.readFileSync(path.join(h.dir, name));
		expect(h.rows[0]).toMatchObject({ status: "success", active: "1", filesize: bytes.length, hash: crypto.createHash("sha256").update(bytes).digest("hex") });
		expect(tempFiles()).toEqual([]);
	});
});

describe("Deleting", () => {

	const remove = (id: string) => deleteStoredFile(id, `${HASH}.webp`, async () => { const had = h.rows.some(r => r.id == id); h.rows = h.rows.filter(r => r.id != id); return had; });

	test("a file deleted while it is processed is not stored", async () => {
		h.rows = [row("1")];
		const t = job("1", await png("red"));
		h.onUpdate = fields => { if (fields.status == "processing") h.rows = []; };
		await expect(getMediaQueue(t.filedata).push(t)).rejects.toThrow();
		expect(storedFiles()).toEqual([]);
		expect(tempFiles()).toEqual([]);
		expect(h.rows).toEqual([]);
	});

	test("the file goes with its last row, never before", async () => {
		h.rows = [row("1"), row("2")];
		for (const id of ["1", "2"]) { const t = job(id, await png("red")); await getMediaQueue(t.filedata).push(t); }
		expect(storedFiles().length).toBe(1);
		expect(await remove("1")).toEqual({ status: "success", fileDeleted: false });
		// The same delete sent twice: the row left belongs to somebody else.
		expect(await remove("1")).toEqual({ status: "gone", fileDeleted: false });
		expect(storedFiles().length).toBe(1);
		expect(await remove("2")).toEqual({ status: "success", fileDeleted: true });
		expect(storedFiles()).toEqual([]);
	});

	test("a delete waits for an upload that is taking the file", async () => {
		h.rows = [row("1")];
		const t = job("1", await png("red"));
		await getMediaQueue(t.filedata).push(t);
		const release = await acquireLock(`name:${HASH}.webp`);
		const deleting = remove("1");
		await new Promise(resolve => setTimeout(resolve, 20));
		h.rows.push(row("2", { status: "success" }));
		release();
		expect(await deleting).toEqual({ status: "success", fileDeleted: false });
		expect(storedFiles().length).toBe(1);
	});
});

describe("The same upload twice at once", () => {

	test("both rows describe the bytes stored", async () => {
		h.rows = [row("1"), row("2")];
		const first = job("1", await png("red"));
		const second = job("2", await png("blue"));
		await Promise.all([getMediaQueue(first.filedata).push(first), getMediaQueue(second.filedata).push(second)]);
		const [name] = storedFiles();
		const hash = crypto.createHash("sha256").update(fs.readFileSync(path.join(h.dir, name))).digest("hex");
		expect(h.rows.map(r => r.hash)).toEqual([hash, hash]);
	});

	test("an untouched file is refused rather than served with other bytes", async () => {
		h.rows = [row("1"), row("2", { hash: HASH })];
		const converted = job("1", await png("red"));
		await getMediaQueue(converted.filedata).push(converted);
		const original = job("2", Buffer.from("other bytes"), { no_transform: true });
		await expect(getMediaQueue(original.filedata).push(original)).rejects.toThrow();
		expect(h.rows[1]).toMatchObject({ status: "error", active: "0" });
	});
});

describe("Stored names", () => {

	const NAME = `${HASH}.mp4`;

	test("the first one keeps the plain name", () => {
		expect(pickStoredName(NAME, false, -1, 100, [])).toBe(NAME);
		expect(pickStoredName(NAME, true, -1, 100, [])).toBe(NAME);
	});

	test("the bytes on disk decide who has it", () => {
		expect(pickStoredName(NAME, false, 100, 100, ["x"])).toBe(NAME);
		expect(pickStoredName(NAME, true, 80, 100, [HASH])).toBe(NAME);
		expect(pickStoredName(NAME, false, 80, 100, ["x"])).toBe(`${HASH}.o.mp4`);
		expect(pickStoredName(NAME, true, 100, 100, [HASH])).toBe(`${HASH}.c.mp4`);
	});

	test("with nothing on disk yet, the rows do", () => {
		expect(pickStoredName(NAME, false, -1, 100, [""])).toBe(`${HASH}.o.mp4`);
		expect(pickStoredName(NAME, true, -1, 100, [""])).toBe(NAME);
		expect(pickStoredName(NAME, true, -1, 100, [HASH])).toBe(`${HASH}.c.mp4`);
		expect(pickStoredName(NAME, false, -1, 100, [HASH, null])).toBe(NAME);
	});
});

describe("Locks", () => {

	test("turns are taken in order and nothing is left behind", async () => {
		const order: number[] = [];
		await Promise.all([1, 2, 3].map(async n => {
			const release = await acquireLock("k");
			await new Promise(resolve => setTimeout(resolve, 5));
			order.push(n);
			release();
			release();
		}));
		expect(order).toEqual([1, 2, 3]);
		(await acquireLock("k"))();
	});
});

describe("Looking at a file", () => {

	test("the size of a picture lying on its side is the one it is seen with", async () => {
		const { default: sharp } = await import("sharp");
		const file = path.join(h.dir, "side.jpg");
		for (const [orientation, size] of [[1, { width: 300, height: 200 }], [3, { width: 300, height: 200 }], [6, { width: 200, height: 300 }]] as const) {
			fs.writeFileSync(file, await sharp({ create: { width: 300, height: 200, channels: 3, background: "red" } }).withMetadata({ orientation }).jpeg().toBuffer());
			expect(await getMediaDimensions(file, { originalmime: "image/jpeg" })).toEqual(size);
		}
	});

	test("a video gives a few hundred frames at most, also when it doesn't say how long it is", async () => {
		const { spawnSync } = await import("child_process");
		const make = (name: string, seconds: number, ...options: string[]): string => {
			const file = path.join(h.dir, name);
			// Pictures one after another, as not every ffmpeg can draw its own.
			const made = spawnSync("ffmpeg", ["-v", "error", "-f", "rawvideo", "-pix_fmt", "gray", "-s", "16x16", "-r", "1", "-i", "-", ...options, file], { input: Buffer.alloc(16 * 16 * seconds, 90) });
			if (made.status != 0) throw new Error(String(made.stderr));
			return file;
		};
		expect((await extractVideoFrames(make("a.mp4", 5), path.join(h.dir, "a"))).length).toBeGreaterThan(0);
		// As a browser records it: no duration in the file.
		expect((await extractVideoFrames(make("b.webm", 5, "-live", "1"), path.join(h.dir, "b"))).length).toBeGreaterThan(0);
		// Longer than what is looked at, and it didn't say.
		expect(await extractVideoFrames(make("c.webm", 700, "-live", "1"), path.join(h.dir, "c"))).toEqual([]);
	}, 30000);
});
