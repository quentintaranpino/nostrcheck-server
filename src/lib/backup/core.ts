// The copies the server makes by itself. They are made in another process with low priority,
// the same script an admin or a cron can run, so all of them are in the same list.

import { ChildProcess, spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

import type { BackupEvery, BackupPart, BackupRecord, BackupState } from "../../interfaces/backup.js";
import { logger } from "../logger.js";
import { getConfig } from "../config/core.js";
import { readHistory } from "./files.js";
import { backupFolder } from "./options.js";
import { backupSlots } from "./plan.js";

const BACKUP_SCRIPT = path.resolve("./scripts/backup.mjs");
const CHECK_MS = 60 * 1000;
// After a start the server has other things to do first.
const FIRST_MS = 10 * 60 * 1000;
// After a ban, and when it couldn't be done.
const FORGET_MS = 30 * 1000;
const FORGET_AGAIN_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// A copy this late is worth a word, by how often they are made.
const LATE_DAYS: Record<BackupEvery, number> = { day: 2, week: 9, month: 33 };

const startedAt = Date.now();
let child: ChildProcess | null = null;
let copying: BackupPart | "" = "";
let timer: NodeJS.Timeout | null = null;
// One that ended without writing why in the folder: it isn't there, it can't be written, or it was killed.
let lost: BackupRecord | null = null;

const setting = (name: string): any => getConfig(null, ["server", "backups", name]);
const isAutomatic = (): boolean => setting("enabled") === true;
const getEvery = (): BackupEvery => ["day", "week", "month"].includes(setting("every")) ? setting("every") : "day";
const getFolder = (): string => backupFolder(process.cwd(), setting("folder"));

// The nearest folder that exists, to know in which disk it will be.
const diskOf = (folder: string): number => {
	for (let at = folder; ; at = path.dirname(at)) {
		try { return fs.statSync(at).dev; } catch { if (path.dirname(at) == at) return -1; }
	}
};

const getHistory = (): BackupRecord[] => {
	const history = readHistory(getFolder());
	return lost != null && (history[0]?.at ?? 0) < lost.at ? [lost, ...history] : history;
};

/** How the copies go, for the dashboard. */
const getBackupState = (): BackupState => {
	const folder = getFolder();
	return {
		running: child != null, part: copying, folder,
		next: isAutomatic() ? backupSlots(Date.now(), getEvery(), String(setting("time") || "04:00")).next : 0,
		sameDisk: diskOf(folder) == diskOf(process.cwd()),
		history: getHistory(),
	};
};

/**
 * What is wrong with the copies, for the overview. Nothing for who never made one.
 */
const getBackupTrouble = (): { days: number, error: string } | null => {
	const history = getHistory();
	const good = history.find(record => record.error == "");
	if (history[0] != undefined && history[0].error != "") return { days: good ? Math.floor((Date.now() - good.at) / DAY_MS) : -1, error: history[0].error };
	const days = good ? Math.floor((Date.now() - good.at) / DAY_MS) : -1;
	return days >= LATE_DAYS[getEvery()] ? { days, error: "" } : null;
};

/**
 * Starts a copy and returns at once.
 * @returns Whether it started.
 */
const startBackup = (): { status: "success" | "error", message: string } => {
	if (child != null) return { status: "error", message: "A copy is already being made" };
	logger.info(`startBackup - Making a copy of the server in ${getFolder()}`);
	// The channel tells the script when this process is gone, however it ends.
	const running = spawn(process.execPath, [BACKUP_SCRIPT], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
	child = running;
	const at = Date.now();
	copying = "";
	try {
		if (running.pid) os.setPriority(running.pid, os.constants.priority.PRIORITY_LOW);
	} catch { /* it runs with the priority of the server */ }
	let output = "";
	const keep = (data: Buffer) => { output = (output + data.toString()).slice(-1000); };
	running.stdout?.on("data", keep);
	running.stderr?.on("data", keep);
	running.on("message", (message: { part?: BackupPart }) => { copying = message.part ?? ""; });
	const end = (code: number | null, reason: string): void => {
		if (child != running) return;
		child = null;
		copying = "";
		if (code == 0) logger.info(`startBackup - ${output.trim().split("\n").join(" | ")}`);
		else {
			const said = (output.trim().split("\n").pop() ?? "").replace(/^backup - /, "");
			if ((readHistory(getFolder())[0]?.at ?? 0) < at) lost = { name: "", at, took: Date.now() - at, version: "", locked: false, parts: [], error: code == null ? `it was stopped (${reason})` : said };
			logger.error(`startBackup - The copy failed (${reason}): ${said}`);
		}
	};
	running.once("error", error => end(null, error.message));
	running.once("close", (code, signal) => end(code, signal ?? `code ${code}`));
	return { status: "success", message: "Making a copy" };
};

const checkBackups = (): void => {
	try {
		if (!isAutomatic() || child != null || Date.now() - startedAt < FIRST_MS) return;
		const { last } = backupSlots(Date.now(), getEvery(), String(setting("time") || "04:00"));
		// One that failed counts as tried, the next goes at its time.
		const tried = getHistory()[0]?.at ?? startedAt;
		if (tried < last) startBackup();
	} catch (error) {
		logger.error(`checkBackups - Error: ${error}`);
	}
};

// Many bans can come together, and a copy can be on its way: once a while later, until it is done.
let forgetting: NodeJS.Timeout | null = null;

/** Deletes from the copies what has just been banned. */
const forgetBanned = (waitMs: number = FORGET_MS): void => {
	if (forgetting || !fs.existsSync(path.join(getFolder(), "files"))) return;
	forgetting = setTimeout(() => {
		const clean = spawn(process.execPath, [BACKUP_SCRIPT, "--clean"], { stdio: ["ignore", "pipe", "pipe"] });
		let said = "";
		const keep = (data: Buffer) => { said = (said + data.toString()).slice(-1000); };
		clean.stdout.on("data", keep);
		clean.stderr.on("data", keep);
		clean.once("error", error => { said = error.message; });
		clean.once("close", code => {
			forgetting = null;
			if (code == 0) return void logger.info(`forgetBanned - ${said.trim()}`);
			if (!said.includes("another copy")) logger.error(`forgetBanned - The banned files are still in the copies: ${said.trim()}`);
			forgetBanned(FORGET_AGAIN_MS);
		});
	}, waitMs);
	forgetting.unref();
};

/** Starts looking at the clock. */
const startBackups = (): void => {
	if (timer) return;
	timer = setInterval(checkBackups, CHECK_MS);
	timer.unref();
};

/** Stops the one being made, before the server ends. What it left goes with the next one. */
const stopBackups = (): void => {
	if (timer) clearInterval(timer);
	timer = null;
	child?.kill();
	child = null;
};

export { startBackups, stopBackups, startBackup, forgetBanned, getBackupState, getBackupTrouble };
