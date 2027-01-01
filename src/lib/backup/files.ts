// What making a copy and bringing it back share: the files of a copy, its history and the
// programs of the system. No project imports: the scripts load this too.

import { ChildProcess, spawn } from "child_process";
import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import { Readable, Transform, Writable } from "stream";
import { pipeline } from "stream/promises";
import { createGunzip } from "zlib";

import type { BackupOptions, BackupPartFile, BackupRecord } from "../../interfaces/backup.js";
import { backupTime } from "./plan.js";
import { unlockStream } from "./lock.js";

const RECORD_FILE = "backup.json";
const HISTORY_FILE = "history.json";
const HISTORY_MAX = 60;

const readJson = <T>(file: string): T | null => {
	try { return JSON.parse(fs.readFileSync(file, "utf8")) as T; } catch { return null; }
};

// Written apart and moved, so nobody reads half of it.
const writeJson = (file: string, data: unknown): void => {
	fs.writeFileSync(`${file}.part`, JSON.stringify(data, null, "\t"), { mode: 0o600 });
	fs.renameSync(`${file}.part`, file);
};

const readRecord = (copy: string): BackupRecord | null => readJson<BackupRecord>(path.join(copy, RECORD_FILE));

/** The copies there are in a folder, whole ones only. */
const listBackups = (folder: string): string[] => {
	try {
		return fs.readdirSync(folder).filter(name => backupTime(name) != null && fs.existsSync(path.join(folder, name, RECORD_FILE))).sort();
	} catch { return []; }
};

/** The copies there are and the ones that failed, newest first. */
const readHistory = (folder: string): BackupRecord[] => {
	const copies = listBackups(folder).map(name => readRecord(path.join(folder, name))).filter((record): record is BackupRecord => record != null);
	const failed = (readJson<BackupRecord[]>(path.join(folder, HISTORY_FILE)) ?? []).filter(record => record.error != "");
	return [...copies, ...failed].sort((a, b) => b.at - a.at).slice(0, HISTORY_MAX);
};

/** Writes down a copy that failed. The others tell it themselves, with their own file. */
const recordFailure = (folder: string, record: BackupRecord): void => {
	const file = path.join(folder, HISTORY_FILE);
	writeJson(file, [record, ...(readJson<BackupRecord[]>(file) ?? [])].slice(0, HISTORY_MAX));
};

const findProgram = (...names: string[]): string => {
	for (const name of names) for (const folder of (process.env.PATH ?? "").split(path.delimiter)) if (folder != "" && fs.existsSync(path.join(folder, name))) return path.join(folder, name);
	throw new Error(`${names[0]} is not installed`);
};

/** Waits for a program to end, and fails with what it said if it ended badly. */
const ended = (child: ChildProcess, name: string): Promise<void> => new Promise((resolve, reject) => {
	let said = "";
	child.stderr?.on("data", data => { said = (said + data).slice(-600); });
	child.once("error", error => reject(new Error(`${name}: ${error.message}`)));
	child.once("close", (code, signal) => code == 0 ? resolve() : reject(new Error(`${name} ended with ${signal ?? `code ${code}`}${said != "" ? `: ${said.trim()}` : ""}`)));
});

/** What a program writes, as a stream that fails when the program does. */
const outputOf = (program: string, args: string[], env: NodeJS.ProcessEnv = {}): Readable => Readable.from((async function* () {
	const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
	const end = ended(child, path.basename(program));
	end.catch(() => undefined);
	try {
		yield* child.stdout as Readable;
		await end;
	} finally { if (child.exitCode == null) child.kill(); }
})(), { objectMode: false });

/** Gives a stream to a program. */
const feed = async (source: Readable, program: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<void> => {
	const child = spawn(program, args, { stdio: ["pipe", "ignore", "pipe"], env: { ...process.env, ...env } });
	const end = ended(child, path.basename(program));
	// When the program ends before reading it all, what it said is worth more than the broken pipe.
	const [fed, done] = await Promise.allSettled([pipeline(source, child.stdin as Writable), end]);
	if (done.status == "rejected") throw done.reason;
	if (fed.status == "rejected") throw fed.reason;
};

const hashing = (): { stream: Transform, result: () => { sha256: string, bytes: number } } => {
	const hash = createHash("sha256");
	let bytes = 0;
	const stream = new Transform({ transform(chunk: Buffer, _encoding, done) { hash.update(chunk); bytes += chunk.length; done(null, chunk); } });
	return { stream, result: () => ({ sha256: hash.digest("hex"), bytes }) };
};

/** Reads a file of a copy to the end, unlocked and decompressed, and checks it is the one that was written. */
const openPart = async (copy: string, part: BackupPartFile, password: string, to: (source: Readable) => Promise<void>): Promise<void> => {
	const read = hashing();
	const steps: Transform[] = [read.stream];
	if (part.file.endsWith(".locked")) steps.push(unlockStream(password));
	if (part.file.replace(/\.locked$/, "").endsWith(".gz")) steps.push(createGunzip());
	const last = steps[steps.length - 1];
	// An error in a step reaches whoever reads the last one.
	const flow = pipeline([fs.createReadStream(path.join(copy, part.file)), ...steps] as any).catch(error => { last.destroy(error); throw error; });
	flow.catch(() => undefined);
	await to(last);
	await flow;
	const found = read.result();
	if (found.sha256 != part.sha256 || found.bytes != part.bytes) throw new Error(`${part.file} is not as it was written`);
};

const checkPart = (copy: string, part: BackupPartFile, password: string): Promise<void> =>
	openPart(copy, part, password, source => pipeline(source, new Writable({ write: (_chunk, _encoding, done) => done() })));

const databaseArgs = (database: BackupOptions["database"]): string[] => ["-h", database.host, ...(database.port ? ["-P", String(database.port)] : []), "-u", database.user];

export { RECORD_FILE, writeJson, readJson, readRecord, listBackups, readHistory, recordFailure, findProgram, outputOf, feed, hashing, openPart, checkPart, databaseArgs };
