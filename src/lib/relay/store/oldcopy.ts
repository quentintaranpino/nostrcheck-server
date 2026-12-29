// The copy of the relay events in the database, once LMDB has them all. An admin decides both
// steps from the overview: to go on without the copy, and later to give its disk back.
//
// The tables stay, with only the events an admin did something with: bans and the log name an
// event by its row (see getEventRows).

import type { PoolConnection, RowDataPacket } from "mysql2/promise";

import { logger } from "../../logger.js";
import { setConfig } from "../../config/core.js";
import { connect } from "../../database/core.js";
import { OldCopy } from "../../../interfaces/relaystore.js";
import { getImportState } from "./autoimport.js";
import { ONLY_MARK, getStoreCount, getStoreMark } from "./env.js";
import { getRelayStorage, getRelayStore, isServingFromStore, isStoreOnly, startStoreOnly } from "./shadow.js";

const TABLES = ["events", "eventtags", "eventmetadata"];
// Under this the tables hold what they have to, and there is nothing worth freeing.
const WORTH_BYTES = 256 * 1024 * 1024;
const LOCK_WAIT_SECONDS = 30;
// The numbering goes on well past the old one, whatever arrives meanwhile.
const ID_MARGIN = 1000;

let freeing = false;
let lastError = "";

const readBytes = async (): Promise<number> => {
	const pool = await connect("readBytes", "relay");
	const names = TABLES.flatMap(table => [table, `${table}_old`]);
	const [rows] = await pool.query<RowDataPacket[]>("SELECT SUM(DATA_LENGTH + INDEX_LENGTH) AS bytes FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)", [names]);
	return Number(rows[0]?.bytes) || 0;
};

/**
 * What can be done now with the copy of the events in the database.
 */
const getOldCopy = async (): Promise<OldCopy> => {
	const store = getRelayStore();
	const nothing: OldCopy = { step: "", events: 0, bytes: 0, since: "", error: lastError, ...getImportState() };
	if (store == null) return nothing;
	if (!isServingFromStore()) return nothing.phase == "none" ? nothing : { ...nothing, step: "move", events: getStoreCount(store), bytes: await readBytes().catch(() => 0) };
	const known = { ...nothing, events: getStoreCount(store), since: getStoreMark(store, ONLY_MARK) ?? "" };
	if (freeing) return { ...known, step: "freeing" };
	try {
		const bytes = await readBytes();
		if (!isStoreOnly()) return { ...known, bytes, step: getRelayStorage() == "lmdb" ? "leave" : "" };
		return { ...known, bytes, step: bytes >= WORTH_BYTES ? "free" : "" };
	} catch (error) {
		logger.error(`getOldCopy - Error reading the size of the event tables: ${error}`);
		return known;
	}
};

/**
 * Goes on with LMDB alone from this moment, without a restart. There is no way back.
 * @returns Whether it did. When it can't yet, everything stays as it was.
 */
const leaveDatabase = async (): Promise<{ status: "success" | "error", message: string }> => {
	if (isStoreOnly()) return { status: "success", message: "The relay already runs on LMDB alone" };
	if (getRelayStorage() != "lmdb" || !isServingFromStore()) return { status: "error", message: "LMDB doesn't have every event yet. Try again when the move has ended" };
	if (!await setConfig("", ["relay", "storage"], "lmdb-only")) return { status: "error", message: "The setting could not be saved" };
	try {
		if (await startStoreOnly()) return { status: "success", message: "The relay runs on LMDB alone" };
	} catch (error) {
		logger.error(`leaveDatabase - Error leaving the database behind: ${error}`);
	}
	// It could have been done in between by the check of every minute.
	if (isStoreOnly()) return { status: "success", message: "The relay runs on LMDB alone" };
	await setConfig("", ["relay", "storage"], "lmdb");
	return { status: "error", message: "Some events are still being written to LMDB. Try again in a few minutes" };
};

const hasTable = async (conn: PoolConnection, table: string): Promise<boolean> => {
	const [rows] = await conn.query<RowDataPacket[]>("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?", [table]);
	return rows.length > 0;
};

// Copies the events an admin did something with, and nothing twice.
const copyKept = async (conn: PoolConnection, from: (table: string) => string, to: (table: string) => string): Promise<number> => {
	const events = from("events"), target = to("events");
	const [rows] = await conn.query<RowDataPacket[]>(`SELECT DISTINCT e.id, e.event_id FROM ${events} e
		JOIN (SELECT CAST(originid AS UNSIGNED) AS id FROM banned WHERE origintable = 'events' UNION SELECT CAST(originid AS UNSIGNED) FROM auditlog WHERE origintable = 'events') k ON k.id = e.id
		WHERE NOT EXISTS (SELECT 1 FROM ${target} t WHERE t.id = e.id)`);
	for (let i = 0; i < rows.length; i += 500) {
		const batch = rows.slice(i, i + 500);
		const eventIds = batch.map(row => row.event_id);
		// The event goes last: with its row in place this is not tried again.
		for (const table of ["eventtags", "eventmetadata"]) await conn.query(`INSERT IGNORE INTO ${to(table)} SELECT * FROM ${from(table)} WHERE event_id IN (?)`, [eventIds]);
		await conn.query(`INSERT IGNORE INTO ${target} SELECT * FROM ${events} WHERE id IN (?)`, [batch.map(row => row.id)]);
	}
	return rows.length;
};

/**
 * Swaps the event tables for new ones with only the rows that are named somewhere, and drops
 * the others. One that was cut halfway goes on from where it was.
 */
const swapTables = async (conn: PoolConnection): Promise<number> => {
	let kept = 0;
	if (!await hasTable(conn, "events_old")) {
		for (const table of TABLES) {
			await conn.query(`DROP TABLE IF EXISTS ${table}_new`);
			await conn.query(`CREATE TABLE ${table}_new LIKE ${table}`);
			const [last] = await conn.query<RowDataPacket[]>(`SELECT MAX(id) AS id FROM ${table}`);
			await conn.query(`ALTER TABLE ${table}_new AUTO_INCREMENT = ${(Number(last[0]?.id) || 0) + ID_MARGIN}`);
		}
		kept += await copyKept(conn, table => table, table => `${table}_new`);
		// All in one go: nobody sees the tables missing.
		await conn.query(`RENAME TABLE ${TABLES.map(table => `${table} TO ${table}_old, ${table}_new TO ${table}`).join(", ")}`);
	}
	// What an admin did while it was copying.
	kept += await copyKept(conn, table => `${table}_old`, table => table);
	// events_old goes last: it is what tells there is something left to do.
	for (const table of [...TABLES].reverse()) await conn.query(`DROP TABLE IF EXISTS ${table}_old`);
	return kept;
};

const freeTables = async (): Promise<void> => {
	const started = Date.now();
	let conn: PoolConnection | null = null;
	try {
		const pool = await connect("freeTables", "relay");
		conn = await pool.getConnection();
		// MariaDB only, and a server without it has no limit to lift.
		await conn.query("SET SESSION max_statement_time = 0").catch(() => undefined);
		await conn.query(`SET SESSION lock_wait_timeout = ${LOCK_WAIT_SECONDS}`);
		const kept = await swapTables(conn);
		logger.warn(`freeTables - The copy of the relay events is no longer in the database, ${kept} events an admin acted on stay. ${Math.round((Date.now() - started) / 1000)} seconds`);
	} catch (error) {
		lastError = "The copy could not be deleted. It can be tried again, the relay is not affected";
		logger.error(`freeTables - Error deleting the copy of the relay events: ${error}`);
	} finally {
		// Not back to the pool, its limits are not the ones of the others.
		conn?.destroy();
		freeing = false;
	}
};

/**
 * Deletes the copy of the events in the database, in the background. There is no way back.
 */
const freeDatabase = async (): Promise<{ status: "success" | "error", message: string }> => {
	if (freeing) return { status: "success", message: "It is being deleted" };
	const store = getRelayStore();
	// The copy is the only thing to go back to until LMDB really is on its own.
	if (store == null || !isStoreOnly() || !isServingFromStore() || getRelayStorage() != "lmdb-only") return { status: "error", message: "The relay still uses the database" };
	if (getStoreCount(store) == 0) return { status: "error", message: "LMDB has no events, nothing was deleted" };
	freeing = true;
	lastError = "";
	void freeTables();
	return { status: "success", message: "It is being deleted" };
};

export { freeDatabase, getOldCopy, leaveDatabase, swapTables };
