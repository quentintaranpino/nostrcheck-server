// The uploaded files of the copies: one folder, files/, that they all share. Each copy adds the
// new ones and takes out the ones that should not be there any more.
//
// A banned file never goes in, by its content and not by its name, nor anything of somebody
// banned. If the ban comes later it is deleted from here (forgetBanned in core.ts).

import fs from "fs";
import path from "path";
import { Readable, Transform, Writable } from "stream";
import { pipeline } from "stream/promises";
import mysql from "mysql2/promise";

import type { BackupOptions, BackupPartFile, UploadLists } from "../../interfaces/backup.js";
import { lockStream, unlockStream } from "./lock.js";

const UPLOADS = "files";
const LOCKED = ".locked";
// Locked with the same password as the files, to know if it is still the one.
const KEY_FILE = ".key";
const GB = 1024 ** 3;

type Options = Pick<BackupOptions, "folder" | "password" | "database" | "mediaPath" | "unreviewed" | "minFreeGB">;

/**
 * Which files go in a copy.
 * @param lists - The files there are, the hashes and names of the banned ones, and the keys of the banned people.
 * @returns Their paths inside the folder of files.
 */
const wantedUploads = ({ files, banned, people }: UploadLists): Set<string> => {
	const wanted = new Set<string>();
	for (const { pubkey, filename, original_hash, hash, localPath } of files) {
		if (!filename || filename.startsWith(".") || /[/\\]/.test(filename) || people.has(pubkey)) continue;
		if ([filename, filename.split(".")[0], original_hash, hash].some(name => name != null && name != "" && banned.has(name))) continue;
		wanted.add(path.join(localPath || pubkey, filename));
	}
	return wanted;
};

const readLists = async (options: Options): Promise<UploadLists> => {
	const db = await mysql.createConnection({ ...options.database, connectTimeout: 20000 });
	try {
		const read = async (sql: string): Promise<any[]> => (await db.query(sql))[0] as any[];
		// A ban is of one row, and other people can have the same file.
		const banned = await read(`SELECT m.original_hash, m.hash, m.filename FROM mediafiles m JOIN banned b ON b.originid = CAST(m.id AS CHAR) AND b.origintable = 'mediafiles' WHERE b.active = 1
			UNION SELECT original_hash, hash, filename FROM mediafiles WHERE held = 1`);
		const people = await read(`SELECT p.hex FROM pubkeys p JOIN banned b ON b.originid = CAST(p.id AS CHAR) AND b.origintable = 'pubkeys' WHERE b.active = 1
			UNION SELECT r.hex FROM registered r JOIN banned b ON b.originid = CAST(r.id AS CHAR) AND b.origintable = 'registered' WHERE b.active = 1`);
		const files = await read(`SELECT pubkey, filename, original_hash, hash, localPath FROM mediafiles WHERE active = 1 AND held = 0${options.unreviewed ? "" : " AND checked = 1"}`);
		return { files, banned: new Set(banned.flatMap(row => [row.original_hash, row.hash, row.filename]).filter(Boolean)), people: new Set(people.map(row => row.hex).filter(Boolean)) };
	} finally { await db.end(); }
};

const filesIn = (folder: string, under = ""): string[] => {
	let found: string[] = [];
	for (const entry of fs.readdirSync(path.join(folder, under), { withFileTypes: true })) {
		const name = path.join(under, entry.name);
		if (entry.isDirectory()) found = found.concat(filesIn(folder, name));
		else if (name != KEY_FILE) found.push(name);
	}
	return found;
};

const isSamePassword = async (place: string, password: string): Promise<boolean> => {
	const key = path.join(place, KEY_FILE);
	if (!fs.existsSync(key)) return password == "";
	if (password == "") return false;
	try {
		await pipeline(fs.createReadStream(key), unlockStream(password), new Writable({ write: (_chunk, _encoding, done) => done() }));
		return true;
	} catch { return false; }
};

const removeFrom = (place: string, names: string[]): void => {
	for (const name of names) {
		fs.rmSync(path.join(place, name), { force: true });
		try { fs.rmdirSync(path.dirname(path.join(place, name))); } catch { /* it has more files */ }
	}
};

/**
 * Takes out of the copies the files that can't be there any more. The ones of a copy being made are seen at its end.
 * @returns How many went.
 */
const cleanUploads = async (options: Options): Promise<number> => {
	const place = path.join(options.folder, UPLOADS);
	if (!fs.existsSync(place)) return 0;
	const lists = await readLists(options), wanted = wantedUploads(lists);
	const there = filesIn(place), gone = there.filter(name => !wanted.has(name.replace(LOCKED, "")));
	// Nobody bans or deletes half of a server in a day. Only the banned ones go then.
	if (gone.length > 100 && gone.length > there.length / 2) {
		const sure = gone.filter(name => {
			const file = path.basename(name).replace(LOCKED, "");
			return lists.banned.has(file) || lists.banned.has(file.split(".")[0]) || lists.people.has(path.dirname(name));
		});
		removeFrom(place, sure);
		throw new Error(`${gone.length} of the ${there.length} files of the copies are not in the list of the server any more, and that is too many to delete them. If it is right, delete ${place}`);
	}
	removeFrom(place, gone);
	return gone.length;
};

/**
 * Brings the folder up to date. In the same disk they are links, that take no space.
 * @returns What the record of the copy says of it.
 */
const copyUploads = async (options: Options): Promise<BackupPartFile> => {
	const place = path.join(options.folder, UPLOADS);
	const isLocked = options.password != "";
	if (fs.existsSync(place) && !await isSamePassword(place, options.password)) fs.rmSync(place, { recursive: true, force: true });
	fs.mkdirSync(place, { recursive: true, mode: 0o700 });
	if (isLocked && !fs.existsSync(path.join(place, KEY_FILE))) await pipeline(Readable.from([Buffer.from("nostrcheck")]), lockStream(options.password), fs.createWriteStream(path.join(place, KEY_FILE), { mode: 0o600 }));

	await cleanUploads(options);
	const there = new Set(filesIn(place));
	const isSameDisk = !isLocked && fs.statSync(place).dev == fs.statSync(options.mediaPath).dev;
	const missing: string[] = [];
	let size = 0;
	for (const name of wantedUploads(await readLists(options))) {
		if (there.has(isLocked ? name + LOCKED : name)) continue;
		const stats = fs.statSync(path.join(options.mediaPath, name), { throwIfNoEntry: false });
		if (!stats?.isFile()) continue;
		missing.push(name);
		size += stats.size;
	}
	const disk = fs.statfsSync(place), room = disk.bavail * disk.bsize, needed = (isSameDisk ? 0 : size) + options.minFreeGB * GB;
	if (room < needed) throw new Error(`not enough space for the files, it needs ${Math.ceil(needed / GB)} GB free and there are ${Math.floor(room / GB)}`);

	for (const name of missing) {
		const source = path.join(options.mediaPath, name), target = path.join(place, isLocked ? name + LOCKED : name);
		fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
		try {
			if (isSameDisk) { fs.linkSync(source, target); continue; }
			const steps: Transform[] = isLocked ? [lockStream(options.password)] : [];
			await pipeline([fs.createReadStream(source), ...steps, fs.createWriteStream(`${target}.part`, { mode: 0o600 })] as any);
			if (!isLocked && fs.statSync(`${target}.part`).size != fs.statSync(source).size) throw new Error(`${name} was not copied whole`);
			fs.renameSync(`${target}.part`, target);
		} catch (error) {
			fs.rmSync(`${target}.part`, { force: true });
			// Deleted meanwhile.
			if (fs.existsSync(source)) throw error;
		}
	}
	// Somebody can have been banned while they were copied.
	await cleanUploads(options);
	return { part: "files", file: `${UPLOADS}/`, bytes: filesIn(place).reduce((sum, name) => sum + fs.statSync(path.join(place, name)).size, 0), sha256: "" };
};

/** Whether the files of the copies are there and open with this password. */
const checkUploads = async (folder: string, password: string): Promise<void> => {
	const place = path.join(folder, UPLOADS);
	if (!fs.existsSync(place)) throw new Error(`the files are not there, they go in ${place}`);
	const isLocked = fs.existsSync(path.join(place, KEY_FILE));
	if (isLocked && !await isSamePassword(place, password)) throw new Error("the password is not the one of the files");
};

/** Puts them in the folder of files of the server. The ones it already has stay. */
const restoreUploads = async (folder: string, password: string, mediaPath: string): Promise<number> => {
	await checkUploads(folder, password);
	const place = path.join(folder, UPLOADS);
	let count = 0;
	for (const name of filesIn(place)) {
		const target = path.join(mediaPath, name.replace(LOCKED, ""));
		if (name.endsWith(".part") || fs.existsSync(target)) continue;
		fs.mkdirSync(path.dirname(target), { recursive: true });
		const steps: Transform[] = name.endsWith(LOCKED) ? [unlockStream(password)] : [];
		await pipeline([fs.createReadStream(path.join(place, name)), ...steps, fs.createWriteStream(`${target}.part`)] as any);
		fs.renameSync(`${target}.part`, target);
		count++;
	}
	return count;
};

export { wantedUploads, copyUploads, cleanUploads, checkUploads, restoreUploads };
