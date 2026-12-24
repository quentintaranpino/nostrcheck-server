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

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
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
		return h.rows.filter(r => r.filename == values[0]);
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
import { getMediaQueue } from "../src/lib/media.js";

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
