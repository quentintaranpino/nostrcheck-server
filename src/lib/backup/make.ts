// Makes a copy of the server while it runs: a folder with a file for each part. It is written
// apart, read again to the end, and only then takes its name and the old ones go.
//
// Runs in its own process (scripts/backup.mjs), from the server or from a cron.

import fs from "fs";
import os from "os";
import path from "path";
import { Readable, Transform } from "stream";
import { pipeline } from "stream/promises";
import { createGzip } from "zlib";

import type { BackupOptions, BackupPart, BackupPartFile, BackupRecord } from "../../interfaces/backup.js";
import { RECORD_FILE, checkPart, databaseArgs, findProgram, hashing, listBackups, outputOf, recordFailure, writeJson } from "./files.js";
import { backupName, keptBackups } from "./plan.js";
import { lockStream } from "./lock.js";
import { cleanUploads, copyUploads } from "./uploads.js";

const GB = 1024 ** 3;
const RUNNING_FILE = ".running";
const EVENT_TABLES = ["events", "eventtags", "eventmetadata"];
// The events an admin did something with: with LMDB alone they are all the database has to keep.
const KEPT = "SELECT CAST(originid AS UNSIGNED) AS id FROM banned WHERE origintable = 'events' UNION SELECT CAST(originid AS UNSIGNED) FROM auditlog WHERE origintable = 'events'";

const sizeOf = (target: string): number => {
	try {
		const stats = fs.lstatSync(target);
		if (!stats.isDirectory()) return stats.size;
		return fs.readdirSync(target).reduce((sum, name) => sum + sizeOf(path.join(target, name)), 0);
	} catch { return 0; }
};

const isAlive = (pid: number): boolean => {
	try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code == "EPERM"; }
};

// One at a time. What one that was cut left behind goes.
const takeTurn = (folder: string): (() => void) => {
	const file = path.join(folder, RUNNING_FILE);
	const mine = `${os.hostname()} ${process.pid}`;
	try { fs.writeFileSync(file, mine, { flag: "wx", mode: 0o600 }); } catch {
		const [host, pid] = fs.readFileSync(file, "utf8").split(" ");
		if (host == os.hostname() && Number(pid) != process.pid && isAlive(Number(pid))) throw new Error("another copy is being made");
		fs.writeFileSync(file, mine, { mode: 0o600 });
	}
	for (const name of fs.readdirSync(folder)) if (/^\d{4}-\d{2}-\d{2}_\d{4}\.part$/.test(name)) fs.rmSync(path.join(folder, name), { recursive: true, force: true });
	return () => fs.rmSync(file, { force: true });
};

const writePart = async (copy: string, part: BackupPart, file: string, source: Readable, options: BackupOptions): Promise<BackupPartFile> => {
	const name = `${file}.gz${options.password != "" ? ".locked" : ""}`;
	const written = hashing();
	const steps: Transform[] = [createGzip({ level: 2, chunkSize: 256 * 1024 })];
	if (options.password != "") steps.push(lockStream(options.password));
	await pipeline([source, ...steps, written.stream, fs.createWriteStream(path.join(copy, name), { mode: 0o600, flush: true } as any)] as any);
	return { part, file: name, ...written.result() };
};

const dumpDatabase = (options: BackupOptions): Readable => {
	const program = findProgram("mariadb-dump", "mysqldump", "mariadb-dump.exe");
	const { database } = options.database;
	const base = ["--single-transaction", "--quick", ...databaseArgs(options.database)];
	const old = EVENT_TABLES.map(table => `${table}_old`);
	const ignore = (tables: string[]): string[] => tables.map(table => `--ignore-table=${database}.${table}`);
	const runs = !options.relayOnly ? [[...base, database]] : [
		[...base, "--no-data", ...ignore(old), database],
		[...base, "--no-create-info", "--skip-triggers", ...ignore([...EVENT_TABLES, ...old]), database],
		[...base, "--no-create-info", "--skip-triggers", `--where=id IN (SELECT id FROM (${KEPT}) kept)`, database, "events"],
		[...base, "--no-create-info", "--skip-triggers", `--where=event_id IN (SELECT e.event_id FROM events e JOIN (${KEPT}) kept ON kept.id = e.id)`, database, "eventtags", "eventmetadata"],
	];
	return Readable.from((async function* () {
		for (const args of runs) {
			let tail = "";
			for await (const chunk of outputOf(program, args, { MYSQL_PWD: options.database.password })) {
				tail = (tail + chunk.toString("latin1", Math.max(0, chunk.length - 200))).slice(-200);
				yield chunk;
			}
			if (!tail.includes("-- Dump completed")) throw new Error("the copy of the database was cut");
		}
	})(), { objectMode: false });
};

// LMDB copies itself without its empty pages, and the copy is opened and counted.
const copyRelay = async (options: BackupOptions, copy: string): Promise<BackupPartFile> => {
	const { openStore, closeStore, getStoreCount } = await import("../relay/store/env.js");
	const source = openStore(options.relayPath, { readOnly: true });
	if (source.store == null) throw new Error(`the relay events can't be read: ${source.message}`);
	const folder = path.join(copy, "relay");
	fs.mkdirSync(folder, { mode: 0o700 });
	const before = getStoreCount(source.store);
	await source.store.root.backup(folder, true);
	await closeStore(source.store);
	const opened = openStore(folder, { readOnly: true });
	if (opened.store == null) throw new Error(`the copy of the relay events can't be opened: ${opened.message}`);
	const after = getStoreCount(opened.store);
	await closeStore(opened.store);
	// The relay goes on meanwhile, so a few more or less is normal.
	if (after < before * 0.99) throw new Error(`the copy of the relay has ${after} events and the relay ${before}`);
	const part = await writePart(copy, "relay", "relay.mdb", fs.createReadStream(path.join(folder, "data.mdb"), { highWaterMark: 1024 * 1024 }), options);
	fs.rmSync(folder, { recursive: true, force: true });
	return part;
};

const settingsPaths = (root: string): string[] => ["config/local.json", "resources", "plugins", "src/pages/static/resources/tenants"].filter(name => fs.existsSync(path.join(root, name)));

const makePart: Record<BackupPart, (options: BackupOptions, copy: string) => Promise<BackupPartFile>> = {
	relay: copyRelay,
	database: (options, copy) => writePart(copy, "database", "database.sql", dumpDatabase(options), options),
	settings: (options, copy) => writePart(copy, "settings", "settings.tar", outputOf(findProgram("tar", "tar.exe"), ["-C", options.root, "-cf", "-", ...settingsPaths(options.root)]), options),
	// In their own folder, for all the copies.
	files: options => copyUploads(options),
};

/** Most a copy can take while it is made, without the files, that see it themselves. The relay counts twice, its copy is compressed afterwards. */
const roomFor = (options: BackupOptions): number => {
	const has = (part: BackupPart): boolean => options.parts.includes(part);
	return (has("relay") ? sizeOf(path.join(options.relayPath, "data.mdb")) * 2 : 0)
		+ (has("settings") ? settingsPaths(options.root).reduce((sum, name) => sum + sizeOf(path.join(options.root, name)), 0) : 0);
};

/**
 * Makes a copy, checks it and takes the old ones away.
 * @param options - What goes in, where and how many stay.
 * @param onPart - Told each time it starts with a part.
 * @returns The record of the copy. With an error when it failed: nothing of it stays, and the old ones don't go.
 */
const makeBackup = async (options: BackupOptions, onPart: (part: BackupPart) => void = () => undefined): Promise<BackupRecord> => {

	const at = Date.now();
	const record: BackupRecord = { name: "", at, took: 0, version: options.version, locked: options.password != "", parts: [], error: "" };
	let free: (() => void) | null = null;
	let copy = "";
	try {
		if (options.parts.length == 0) throw new Error("there is nothing chosen to copy");
		// Anybody could download it from there, and a copy has the keys of the server.
		const open = [options.mediaPath, path.join(options.root, "src/pages/static"), path.join(options.root, "dist"), options.relayPath];
		if (open.some(place => !path.relative(place, options.folder).startsWith("..") && !path.isAbsolute(path.relative(place, options.folder)))) throw new Error("the copies can't be in that folder, the server uses it or shows it to people");
		fs.mkdirSync(options.folder, { recursive: true, mode: 0o700 });
		free = takeTurn(options.folder);

		const disk = fs.statfsSync(options.folder);
		const room = disk.bavail * disk.bsize, needed = roomFor(options) + options.minFreeGB * GB;
		if (room < needed) throw new Error(`not enough space, it needs ${Math.ceil(needed / GB)} GB free and there are ${Math.floor(room / GB)}`);

		const name = backupName(at);
		if (fs.existsSync(path.join(options.folder, name))) throw new Error("there is already a copy of this minute");
		copy = path.join(options.folder, `${name}.part`);
		fs.mkdirSync(copy, { mode: 0o700 });

		// The database goes before the files, so that none in its list is missing.
		for (const part of options.parts) {
			onPart(part);
			record.parts.push(await makePart[part](options, copy));
		}
		for (const part of record.parts) if (part.part != "files") await checkPart(copy, part, options.password);

		record.name = name;
		record.took = Date.now() - at;
		writeJson(path.join(copy, RECORD_FILE), record);
		fs.renameSync(copy, path.join(options.folder, name));
		copy = "";

		const names = listBackups(options.folder), kept = keptBackups(names, options.keep);
		for (const old of names) if (!kept.has(old)) fs.rmSync(path.join(options.folder, old), { recursive: true, force: true });
	} catch (error) {
		record.error = error instanceof Error ? error.message : String(error);
		record.name = "";
		record.parts = [];
		record.took = Date.now() - at;
		try {
			if (copy != "") fs.rmSync(copy, { recursive: true, force: true });
			if (free != null) recordFailure(options.folder, record);
		} catch { /* the error that matters is the first one */ }
	} finally { free?.(); }
	return record;
};

/** Takes the banned files out of the copies. Throws when a copy is being made. */
const cleanBackups = async (options: BackupOptions): Promise<number> => {
	if (!fs.existsSync(options.folder)) return 0;
	const free = takeTurn(options.folder);
	try { return await cleanUploads(options); } finally { free(); }
};

export { makeBackup, cleanBackups, roomFor };
