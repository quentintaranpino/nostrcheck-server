import type { IncomingMessage } from "http";
import type { Socket } from "net";
import type { ExtendedWebSocket } from "../../interfaces/relay.js";
import { connect, dbMultiSelect } from "../database/core.js";
import { logger } from "../logger.js";
import { dayKey } from "../frontend/account.js";
import { OTHER_APPS, appOf, refusalCode } from "../frontend/usage.js";
import type { UsageKind, UsageRow } from "../frontend/usage.js";

/**
 * Who uses the relay and what it refuses, as numbers per day: by app or site and by
 * reason. No addresses and no keys, not even in memory.
 */

const FLUSH_MS = 60 * 1000;
const TIDY_MS = 24 * 60 * 60 * 1000;
const KEEP_DAYS = 400;
// Anyone can write the app they say they are: past this many in a day the rest go as one.
const MAX_APPS = 200;
// The same with the kinds of event, that go from 0 to 65535.
const MAX_KINDS = 300;

type Open = { app: string; raw: Socket | undefined; counted: number; hits: Set<string> };

let pending = new Map<string, number>();
let today = { day: "", apps: new Set<string>(), kinds: new Set<number>() };
// By kind of event: characters sent live and in answers, and events. Apart, there are thousands a second.
let events = new Map<number, { live: number; asked: number; sent: number }>();
const open = new Map<ExtendedWebSocket, Open>();

const add = (kind: UsageKind, name: string, amount: number = 1): void => {
	const key = `${today.day}|${kind}|${name}`;
	pending.set(key, (pending.get(key) || 0) + amount);
};

const addPeak = (amount: number, day: string = today.day): void => {
	const key = `${day}|peak|`;
	pending.set(key, Math.max(pending.get(key) || 0, amount));
};

const startDay = (): void => {
	const day = dayKey(new Date());
	if (today.day != day) today = { day, apps: new Set(), kinds: new Set() };
};

/** The app as it is counted today. */
const countedApp = (app: string): string => {
	startDay();
	if (!today.apps.has(app) && today.apps.size >= MAX_APPS) return OTHER_APPS;
	today.apps.add(app);
	return app;
};

/** Looks at how many connections are open now. Called once a minute, for the average. */
const sampleOpen = (): void => {
	startDay();
	add("samples", "");
	addPeak(open.size);
	for (const { app } of open.values()) add("open", countedApp(app));
};

/** What went out to a connection since the last time, as it goes on the network. */
const countBytes = (connection: Open): void => {
	const written = connection.raw?.bytesWritten || 0;
	if (written <= connection.counted) return;
	add("bytes", countedApp(connection.app), written - connection.counted);
	connection.counted = written;
};

/** Counts a connection from here to its end. */
const noteConnection = (socket: ExtendedWebSocket, req: IncomingMessage): void => {
	const raw = (socket as unknown as { _socket?: Socket })._socket;
	const connection: Open = { app: appOf(req.headers["user-agent"], req.headers.origin, socket.worker), raw, counted: raw?.bytesWritten || 0, hits: new Set() };
	open.set(socket, connection);
	add("connections", countedApp(connection.app));
	socket.on("close", () => {
		countBytes(connection);
		open.delete(socket);
	});
};

const noteMessage = (socket: ExtendedWebSocket): void => {
	const connection = open.get(socket);
	if (connection) add("messages", countedApp(connection.app));
};

/**
 * Counts an answer if it is a no.
 * @param payload - What the client is told.
 * @param notices - Whether a NOTICE counts: not when an OK goes with it.
 */
const noteReply = (socket: ExtendedWebSocket, payload: unknown, notices: boolean = false): void => {
	if (!Array.isArray(payload)) return;
	const [type, , third, fourth] = payload;
	const text = type == "OK" && third === false ? fourth : type == "CLOSED" || type == "NEG-ERR" ? third : type == "NOTICE" && notices ? payload[1] : null;
	// "closed:" is a sync left half way, nobody is refused.
	if (typeof text != "string" || text.startsWith("closed:")) return;
	const connection = open.get(socket);
	if (!connection) return;
	const code = refusalCode(text);
	const name = `${code} ${countedApp(connection.app)}`;
	add("refused", name);
	if (connection.hits.has(code)) return;
	connection.hits.add(code);
	add("hit", name);
};

/**
 * Counts an event sent to a client.
 * @param how - "live" as it arrives, "asked" in the answer to a question.
 * @param size - Characters, before compressing.
 */
const noteEvent = (kind: number, size: number, how: "live" | "asked"): void => {
	let counts = events.get(kind);
	if (!counts) events.set(kind, counts = { live: 0, asked: 0, sent: 0 });
	counts[how] += size;
	counts.sent++;
};

const countEvents = (): void => {
	startDay();
	const batch = events;
	events = new Map();
	for (const [kind, counts] of batch) {
		const known = today.kinds.has(kind) || today.kinds.size < MAX_KINDS;
		if (known) today.kinds.add(kind);
		for (const how of ["live", "asked", "sent"] as const) if (counts[how] > 0) add(how, known ? String(kind) : OTHER_APPS, counts[how]);
	}
};

/** Writes what is waiting. What can't be written waits for the next time. */
const flushUsage = async (): Promise<void> => {
	for (const connection of open.values()) countBytes(connection);
	countEvents();
	if (pending.size == 0) return;
	const batch = [...pending];
	pending = new Map();
	try {
		const pool = await connect("flushUsage");
		await pool.query(
			`INSERT INTO relayusage (day, kind, name, amount) VALUES ${batch.map(() => "(?, ?, ?, ?)").join(", ")} ON DUPLICATE KEY UPDATE amount = IF(kind = 'peak', GREATEST(amount, VALUES(amount)), amount + VALUES(amount))`,
			batch.flatMap(([key, count]) => [...key.split("|"), count]));
	} catch (error) {
		logger.error(`flushUsage - Relay usage not saved, trying again later: ${error}`);
		for (const [key, count] of batch) {
			const [day, kind] = key.split("|");
			if (kind == "peak") addPeak(count, day);
			else pending.set(key, (pending.get(key) || 0) + count);
		}
	}
};

const tidyUsage = async (): Promise<void> => {
	try {
		const pool = await connect("tidyUsage");
		await pool.query("DELETE FROM relayusage WHERE day < CURDATE() - INTERVAL ? DAY", [KEEP_DAYS]);
	} catch (error) {
		logger.warn(`tidyUsage - ${error}`);
	}
};

/** Starts the writes and the daily tidy up. Called once, when the server starts. */
const startUsage = (): void => {
	let busy = false;
	setInterval(async () => {
		if (busy) return;
		busy = true;
		try { sampleOpen(); await flushUsage(); } finally { busy = false; }
	}, FLUSH_MS).unref();
	setTimeout(tidyUsage, 5 * FLUSH_MS).unref();
	setInterval(tidyUsage, TIDY_MS).unref();
};

/** The counts from a day on, up to this moment. `day` is YYYY-MM-DD. */
const readUsage = async (day: string): Promise<UsageRow[]> => {
	await flushUsage();
	const rows = await dbMultiSelect(["DATE_FORMAT(day, '%Y-%m-%d') AS date", "kind", "name", "amount"], "relayusage", "day >= ?", [day], false);
	return (rows || []).map(row => ({ day: String(row.date), kind: row.kind as UsageKind, name: String(row.name), amount: Number(row.amount) || 0 }));
};

/** The first day there are counts of, "" before the first one. */
const usageSince = async (): Promise<string> => {
	const rows = await dbMultiSelect(["DATE_FORMAT(MIN(day), '%Y-%m-%d') AS date"], "relayusage", "kind = ?", ["connections"], true);
	return String(rows?.[0]?.date || "");
};

export { flushUsage, noteConnection, noteEvent, noteMessage, noteReply, readUsage, sampleOpen, startUsage, usageSince };
