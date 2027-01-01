import { describe, expect, it } from "vitest";
import { Readable } from "stream";
import { backupName, backupSlots, backupTime, keptBackups } from "../src/lib/backup/plan.js";
import { lockStream, unlockStream } from "../src/lib/backup/lock.js";
import { wantedUploads } from "../src/lib/backup/uploads.js";
import { backupOptions } from "../src/lib/backup/options.js";

const at = (text: string) => new Date(text).getTime();
const through = async (data: Buffer, step: NodeJS.ReadWriteStream): Promise<Buffer> => {
	const out: Buffer[] = [];
	const source = Readable.from([data.subarray(0, 700), data.subarray(700)]);
	source.pipe(step);
	for await (const piece of step) out.push(Buffer.from(piece as Buffer));
	return Buffer.concat(out);
};

describe("when a copy is made", () => {
	it("goes by day, week from Sunday and month", () => {
		const now = at("2027-01-13T10:00:00");	// a Wednesday
		expect(backupSlots(now, "day", "04:00")).toEqual({ last: at("2027-01-13T04:00:00"), next: at("2027-01-14T04:00:00") });
		expect(backupSlots(now, "day", "23:30")).toEqual({ last: at("2027-01-12T23:30:00"), next: at("2027-01-13T23:30:00") });
		expect(backupSlots(now, "week", "04:00")).toEqual({ last: at("2027-01-10T04:00:00"), next: at("2027-01-17T04:00:00") });
		expect(backupSlots(now, "month", "04:00")).toEqual({ last: at("2027-01-01T04:00:00"), next: at("2027-02-01T04:00:00") });
	});
	it("reads its time back from the name", () => {
		expect(backupName(at("2027-01-01T04:00:30"))).toBe("2027-01-01_0400");
		expect(backupTime("2027-01-01_0400")).toBe(at("2027-01-01T04:00:00"));
	});
});

describe("which copies stay", () => {
	const days = Array.from({ length: 60 }, (_, day) => backupName(new Date(2026, 10, 3 + day, 4).getTime()));	// 3 Nov to 1 Jan
	it("keeps the latest, the first of the week and the first of the month", () => {
		expect([...keptBackups(days, { daily: 2, weekly: 1, monthly: 1 })].sort()).toEqual(["2026-12-27_0400", "2026-12-31_0400", "2027-01-01_0400"]);
		expect([...keptBackups(days, { daily: 1, weekly: 0, monthly: 2 })].sort()).toEqual(["2026-12-01_0400", "2027-01-01_0400"]);
	});
	it("never deletes the newest one", () => {
		expect([...keptBackups(days, { daily: 0, weekly: 0, monthly: 0 })]).toContain("2027-01-01_0400");
	});
});

describe("the uploaded files of a copy", () => {
	const file = (pubkey: string, hash: string, localPath: string | null = "abcd", name = `${hash}.webp`) => ({ pubkey, filename: name, original_hash: hash, hash: `${hash}-served`, localPath });
	const wanted = (files: ReturnType<typeof file>[], banned: string[] = [], people: string[] = []) => [...wantedUploads({ files, banned: new Set(banned), people: new Set(people) })].map(name => name.replaceAll("\\", "/"));
	it("are where the server has them", () => {
		expect(wanted([file("ana", "h1"), file("ana", "h2", null)])).toEqual(["abcd/h1.webp", "ana/h2.webp"]);
	});
	it("never are a banned one, whoever uploaded it and whatever it is called", () => {
		expect(wanted([file("ana", "h1"), file("bob", "h1", "abcd", "other.webp"), file("bob", "h3", "abcd", "h1.png"), file("bob", "h2")], ["h1"])).toEqual(["abcd/h2.webp"]);
		expect(wanted([file("ana", "h1")], ["h1-served"])).toEqual([]);
	});
	it("never are of somebody banned, nor outside their folder", () => {
		expect(wanted([file("ana", "h1"), file("bob", "h2")], [], ["ana"])).toEqual(["abcd/h2.webp"]);
		expect(wanted([file("ana", "h1", "abcd", "../x.webp"), file("ana", "h2", "abcd", ".key")])).toEqual([]);
	});
});

describe("a copy with a password", () => {
	const data = Buffer.alloc(2 * 1024 * 1024 + 123, "nostr");
	it("comes back the same", async () => {
		const locked = await through(data, lockStream("a password"));
		expect(locked.includes("nostrnostr")).toBe(false);
		expect((await through(locked, unlockStream("a password"))).equals(data)).toBe(true);
	});
	it("doesn't open with another one, cut or changed", async () => {
		const locked = await through(data, lockStream("a password"));
		await expect(through(locked, unlockStream("another"))).rejects.toThrow();
		await expect(through(locked.subarray(0, 1024 * 1024 + 200), unlockStream("a password"))).rejects.toThrow();
		const changed = Buffer.from(locked); changed[1500] ^= 1;
		await expect(through(changed, unlockStream("a password"))).rejects.toThrow();
	});
});

describe("what goes in", () => {
	const config = { server: { backups: { relay: true, database: true, settings: true, files: true, daily: "3", folder: "" } }, relay: { storage: "lmdb-only" }, storage: { type: "local" }, database: { host: "127.0.0.1" } };
	it("is what the settings say and this server has", () => {
		expect(backupOptions(config, "/srv", "1", {}).parts).toEqual(["relay", "database", "settings", "files"]);
		expect(backupOptions({ ...config, relay: { storage: "mysql" }, storage: { type: "remote" } }, "/srv", "1", {}).parts).toEqual(["database", "settings"]);
		expect(backupOptions(config, "/srv", "1", {}).keep).toEqual({ daily: 3, weekly: 1, monthly: 1 });
	});
	it("takes the database from the environment with Docker", () => {
		expect(backupOptions(config, "/srv", "1", { DATABASE_HOST: "mariadb" }).database.host).toBe("mariadb");
	});
});
