// relay.storage = "lmdb" on a server that already had events: brings them into the LMDB
// store without anyone asking. Until it ends the relay answers from memory and MySQL, and
// then it changes by itself (isServingFromStore), without a restart.
//
// The reading runs in its own process with low priority, the same script an admin can run by
// hand. It goes on from where it was after a restart. An empty database has nothing to bring
// and is done here at once.

import { ChildProcess, spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { RowDataPacket } from "mysql2";

import { logger } from "../../logger.js";
import { getConfig } from "../../config/core.js";
import { connect } from "../../database/core.js";
import { StoreEnv } from "../../../interfaces/relaystore.js";
import { GAP_MARK, IMPORT_CURSOR_PREFIX, getStoreCount, getStoreMark, isStoreWhole } from "./env.js";
import { importEvents, mysqlImportSource } from "./import.js";
import { getRelayStorage, getRelayStore, getTenantScope, isFollowChecked } from "./shadow.js";

const IMPORT_SCRIPT = path.resolve("./scripts/relay-lmdb-import.mjs");
const CHECK_MS = 10 * 60 * 1000;
const WAIT_MS = 10 * 1000;
const WATCH_MS = 30 * 1000;
const RETRY_FIRST_MS = 60 * 1000;
const RETRY_MAX_MS = 6 * 60 * 60 * 1000;
// Room the store takes for each byte of the MySQL tables, on the safe side: it was 0.25 on a
// server with half of its rows inactive.
const STORE_SHARE = 0.6;
const MB = 1024 * 1024;

type ImportPhase = "none" | "waiting" | "running" | "space" | "failed";

interface ImportState {
	phase: ImportPhase;
	percent: number;
	// Megabytes, when there isn't enough room.
	needed: number;
	free: number;
}

// How big what MySQL has is. rows and bytes are estimates.
interface SourceSize { rows: number; bytes: number; firstId: number; lastId: number }

const state: ImportState = { phase: "none", percent: 0, needed: 0, free: 0 };
let timer: NodeJS.Timeout | null = null;
let child: ChildProcess | null = null;
let failures = 0;
let started = false;

/**
 * How the import goes, for the dashboard.
 */
const getImportState = (): ImportState => ({ ...state });

const readSourceSize = async (): Promise<SourceSize | null> => {
	try {
		const pool = await connect("readSourceSize", "relay");
		const [tables] = await pool.query<RowDataPacket[]>("SELECT TABLE_NAME AS name, TABLE_ROWS AS n, DATA_LENGTH + INDEX_LENGTH AS bytes FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('events', 'eventtags', 'eventmetadata')");
		const [ids] = await pool.query<RowDataPacket[]>("SELECT MIN(id) AS first, MAX(id) AS last FROM events");
		return {
			rows: Number(tables.find(table => table.name == "events")?.n) || 0,
			bytes: tables.reduce((sum, table) => sum + (Number(table.bytes) || 0), 0),
			firstId: Number(ids[0]?.first) || 0,
			lastId: Number(ids[0]?.last) || 0,
		};
	} catch (error) {
		logger.error(`readSourceSize - Error reading the size of the event tables: ${error}`);
		return null;
	}
};

/**
 * Whether the disk has room for what is left to bring.
 * @param bytes - Size of the event tables in MySQL.
 * @param stored - Size of the store file now: a store that is written again uses its own pages.
 * @param free - Free space of the disk.
 * @param reserve - relay.lmdb.minFreeMB, in bytes: under it the store takes no events.
 * @returns Whether it fits, and what has to be free, in bytes.
 */
const fitsOnDisk = (bytes: number, stored: number, free: number, reserve: number): { fits: boolean, needed: number } => {
	const needed = Math.max(0, bytes * STORE_SHARE - stored) + reserve;
	return { fits: free >= needed, needed };
};

/**
 * Share of the import already done: the events pass goes by id, and the two before it are short.
 * From the first id there is: a server that deletes old events starts far from 1.
 */
const importPercent = (cursor: string | null, firstId: number, lastId: number): number => {
	if (cursor == "done") return 99;
	if (!cursor || lastId <= 0) return 0;
	return Math.max(0, Math.min(99, Math.floor(((Number(cursor) || 0) - firstId + 1) / (lastId - firstId + 1) * 100)));
};

const getReserve = (): number => (Number(getConfig(null, ["relay", "lmdb", "minFreeMB"])) || 0) * MB;

const readDisk = (store: StoreEnv): { free: number, stored: number } => {
	const disk = fs.statfsSync(store.path);
	const file = path.join(store.path, "data.mdb");
	return { free: disk.bavail * disk.bsize, stored: fs.existsSync(file) ? fs.statSync(file).size : 0 };
};

const plan = (ms: number): void => {
	if (timer) clearTimeout(timer);
	timer = started ? setTimeout(() => { checkImport().catch(error => { logger.error(`checkImport - Error: ${error}`); plan(CHECK_MS); }); }, ms) : null;
	timer?.unref();
};

const failed = (reason: string): void => {
	const wait = Math.min(RETRY_FIRST_MS * 2 ** failures, RETRY_MAX_MS);
	failures++;
	state.phase = "failed";
	logger.error(`autoImport - The older events could not be brought into LMDB (${reason}), the relay goes on answering from the database. Trying again in ${Math.round(wait / 60000)} minutes`);
	plan(wait);
};

const finished = (store: StoreEnv): void => {
	failures = 0;
	state.phase = "none";
	logger.info(`autoImport - Every event is in LMDB (${getStoreCount(store)}), the relay answers from it`);
	plan(CHECK_MS);
};

const noRoom = (needed: number, free: number): void => {
	// Once, not every time it looks.
	if (state.phase != "space") logger.warn(`autoImport - Bringing the older events into LMDB needs ${Math.ceil(needed / MB)} MB free and there are ${Math.floor(free / MB)}. The relay goes on answering from the database until there is room`);
	Object.assign(state, { phase: "space", needed: Math.ceil(needed / MB), free: Math.floor(free / MB) });
	plan(CHECK_MS);
};

const runImport = (store: StoreEnv, size: SourceSize): void => {

	state.phase = "running";
	logger.info(`autoImport - Bringing about ${size.rows} events from the database into LMDB. The relay goes on as before meanwhile`);

	// The channel tells the script when this process is gone, however it ends.
	const running = spawn(process.execPath, [IMPORT_SCRIPT, "--batch", "2000", "--pause", "100"], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
	child = running;
	try {
		if (running.pid) os.setPriority(running.pid, os.constants.priority.PRIORITY_LOW);
	} catch { /* it runs with the priority of the server */ }

	let output = "";
	const keep = (data: Buffer) => { output = (output + data.toString()).slice(-2000); };
	running.stdout?.on("data", keep);
	running.stderr?.on("data", keep);

	let outOfRoom = 0;
	let ended = false;
	const watch = setInterval(() => {
		try {
			state.percent = importPercent(getStoreMark(store, `${IMPORT_CURSOR_PREFIX}events`), size.firstId, size.lastId);
			const { free } = readDisk(store);
			if (free < getReserve()) { outOfRoom = free; running.kill(); }
		} catch { /* the store is being closed */ }
	}, WATCH_MS);
	watch.unref();

	const end = (reason: string): void => {
		if (ended) return;
		ended = true;
		clearInterval(watch);
		child = null;
		if (!started) return;
		if (outOfRoom > 0) return noRoom(getReserve(), outOfRoom);
		if (isStoreWhole(store)) return finished(store);
		failed(`${reason}${output != "" ? `: ${output.trim().split("\n").slice(-3).join(" | ").slice(0, 400)}` : ""}`);
	};
	running.once("error", error => end(error.message));
	running.once("exit", (code, signal) => end(`the import ended with ${signal ?? `code ${code}`}`));
};

let isReady: () => boolean = () => true;

const checkImport = async (): Promise<void> => {

	if (!started || child) return;
	// "shadow" is for comparing by hand and "mysql" has no store.
	if (!["lmdb", "lmdb-only"].includes(getRelayStorage())) { state.phase = "none"; return plan(CHECK_MS); }
	const store = getRelayStore();
	if (store == null) return plan(CHECK_MS);
	if (!isFollowChecked()) return plan(WAIT_MS);
	if (isStoreWhole(store)) { state.phase = "none"; return plan(CHECK_MS); }

	const size = await readSourceSize();
	if (!started) return;
	if (size == null) return failed("the database did not answer");

	const isEmpty = size.lastId == 0;
	// The import starts by emptying a store with a gap. If the database has far less than
	// it, the database is what is missing events: that is for a person to look at.
	const inStore = getStoreCount(store);
	if (getStoreMark(store, GAP_MARK) != null && inStore > 0 && (isEmpty || size.rows * 4 < inStore)) {
		return failed(`the store has ${inStore} events and the database about ${size.rows}, nothing was touched. Look at which one is right and run node scripts/relay-lmdb-import.mjs`);
	}

	if (isEmpty) {
		const result = await importEvents(store, mysqlImportSource, { getScope: getTenantScope });
		if (!started) return;
		return result.status == "success" ? finished(store) : failed(result.message);
	}

	state.percent = importPercent(getStoreMark(store, `${IMPORT_CURSOR_PREFIX}events`), size.firstId, size.lastId);
	const { free, stored } = readDisk(store);
	const room = fitsOnDisk(size.bytes, stored, free, getReserve());
	if (!room.fits) return noRoom(room.needed, free);

	// The load after a start reads the same tables, and it goes first.
	if (!isReady()) { state.phase = "waiting"; return plan(WAIT_MS); }
	runImport(store, size);
};

/**
 * Starts looking after the store: imports what is missing now, and again if it ever falls
 * behind the database. Returns at once.
 * @param ready - Whether the relay finished loading, the import waits for it.
 */
const startAutoImport = (ready: () => boolean = () => true): void => {
	if (started) return;
	started = true;
	isReady = ready;
	plan(0);
};

/** Stops it before the store is closed. The next start goes on from there. */
const stopAutoImport = async (): Promise<void> => {
	started = false;
	if (timer) clearTimeout(timer);
	timer = null;
	const running = child;
	if (!running || running.exitCode != null) return;
	await new Promise<void>(resolve => {
		const force = setTimeout(() => { running.kill("SIGKILL"); resolve(); }, 2000);
		running.once("exit", () => { clearTimeout(force); resolve(); });
		running.kill();
	});
};

export { startAutoImport, stopAutoImport, getImportState, fitsOnDisk, importPercent, ImportState };
