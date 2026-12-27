import { beforeEach, describe, expect, test, vi } from 'vitest';

// banEntity against a stubbed database: what matters is which files it hands to purgeServedFiles.
const { purgeServedFiles, purgeDomains, mediaRows } = vi.hoisted(() => ({
	purgeServedFiles: vi.fn(async (..._args: any[]): Promise<void> => undefined),
	purgeDomains: { list: [] as string[] },
	mediaRows: [] as any[],
}));

const H = "a".repeat(64);
const P = "c".repeat(64);

vi.mock("../lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../lib/config/core.js", () => ({ getConfig: () => "serverpubkey", isModuleEnabled: () => true }));
vi.mock("../lib/redis/client.js", () => ({ initRedis: vi.fn(async () => ({ set: vi.fn(async () => true), del: vi.fn(async () => 1), delByFilenames: vi.fn(async () => 0) })) }));
vi.mock("../lib/audit/core.js", () => ({ logAuditEvent: vi.fn(async () => true) }));
vi.mock("../lib/storage/core.js", () => ({ deleteFile: vi.fn(async () => true) }));
vi.mock("../lib/security/cloudflare.js", () => ({ cloudflareBanIp: vi.fn(), cloudflareUnbanIp: vi.fn() }));
vi.mock("../lib/security/cfpurge.js", () => ({ getPurgeDomains: () => purgeDomains.list }));
vi.mock("../lib/servecache.js", () => ({ purgeServedFiles: (...args: any[]) => purgeServedFiles(...args) }));
vi.mock("../lib/database/core.js", () => ({
	dbInsert: vi.fn(async () => 1),
	dbUpdate: vi.fn(async () => true),
	dbMultiSelect: vi.fn(async (fields: string[], table: string, where: string) => {
		if (table == "banned") return [];
		if (table == "registered") return fields.includes("hex") ? [{ hex: P, id: 7 }] : [{ id: 7 }];
		if (table == "mediafiles" && where.startsWith("pubkey = ?")) return mediaRows;
		if (table == "mediafiles" && fields.length == 1 && fields[0] == "id") return [{ id: 5 }];
		if (table == "mediafiles" && fields.length == 1 && fields[0] == "filename") return [{ filename: `${H}.webp` }, { filename: `${H}.png` }];
		if (table == "mediafiles") return [{ original_hash: H, id: 5, filename: `${H}.webp` }];
		return [];
	}),
}));

import { banEntity } from "../lib/security/banned.js";

describe("Bans purge what they stop serving", () => {

	beforeEach(() => { purgeServedFiles.mockClear(); purgeDomains.list = []; mediaRows.length = 0; });

	test("a file ban purges every file of the blob", async () => {
		const result = await banEntity(5, "mediafiles", "", "admin", "admin", "CSAM");
		expect(result.status).toBe("success");
		expect(purgeServedFiles).toHaveBeenCalledWith([`${H}.webp`, `${H}.png`], { priority: 1, csam: true });
	});

	test("a batch collects the names for one purge at the end", async () => {
		const later: string[] = [];
		await banEntity(5, "mediafiles", "", "admin", "admin", "CSAM", later);
		expect(later).toEqual([`${H}.webp`, `${H}.png`]);
		expect(purgeServedFiles).not.toHaveBeenCalled();
	});

	test("a pubkey ban purges the uploader's active files from the CDN, only when purge is on", async () => {
		mediaRows.push({ filename: `${H}.webp`, hash: H, original_hash: H, pubkey: P, mimetype: "image/webp" });
		await banEntity(7, "registered", "", "admin", "admin", "SPAM");
		expect(purgeServedFiles).not.toHaveBeenCalled();

		purgeDomains.list = ["nostrcheck.me"];
		const result = await banEntity(7, "registered", "", "admin", "admin", "SPAM");
		expect(result.status).toBe("success");
		expect(purgeServedFiles).toHaveBeenCalledWith(mediaRows, { localCache: false, priority: 1 });
	});
});
