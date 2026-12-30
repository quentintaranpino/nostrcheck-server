import { AccountSigns, Doubt, DoubtAccount, DoubtReason, DoubtRun, FamilySign } from "../interfaces/doubts.js";
import { HEX64 } from "../interfaces/nostr.js";
import { getConfig, isModuleEnabled } from "./config/core.js";
import { connect, dbMultiSelect, dbSelect, dbUpsert } from "./database/core.js";
import { buildTrust, findDoubts } from "./doubtrules.js";
import { logger } from "./logger.js";
import { isServingFromStore, readRelayStore } from "./relay/store/shadow.js";

// Looks over the addresses once a day, the old ones too, and keeps the ones in doubt for the
// dashboard. The reading goes in small bites on the threads of the web pages.

const JOB = "doubts";
const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_MS = 10 * 60 * 1000;
const BITE = 50;

let looking = false;

const inBites = <T>(items: T[]): T[][] => Array.from({ length: Math.ceil(items.length / BITE) }, (_, i) => items.slice(i * BITE, (i + 1) * BITE));

const readAccounts = async (): Promise<(DoubtAccount & { admin: boolean })[]> => {
	const rows = await dbMultiSelect(
		["id", "LOWER(hex) AS hex", "username", "UNIX_TIMESTAMP(date) AS at", "allowed", "checked", "EXISTS (SELECT 1 FROM transactions WHERE transactions.id = registered.transactionid AND transactions.paid = 1) AS paid"],
		"registered", "active = 1 ORDER BY id", [], false);
	return rows.map(row => ({
		id: Number(row.id), key: String(row.hex), name: String(row.username), at: Number(row.at) || 0,
		admin: Number(row.allowed) == 1, safe: Number(row.allowed) == 1 || Number(row.checked) == 1 || Number(row.paid) == 1,
	})).filter(account => HEX64.test(account.key));
};

/** The answer of the relay for all these keys, null when it left some without. */
const readSigns = async (keys: string[]): Promise<AccountSigns | null> => {
	const all: AccountSigns = { reports: [], mutes: [], notes: [], abouts: [] };
	for (const bite of inBites(keys)) {
		const signs = await readRelayStore("accountSigns", [bite], 10000);
		if (signs == null) return null;
		all.reports.push(...signs.reports);
		all.mutes.push(...signs.mutes);
		all.notes.push(...signs.notes);
		all.abouts.push(...signs.abouts);
	}
	return all;
};

const readLists = async (keys: string[], lists: Map<string, string[]>): Promise<boolean> => {
	for (const bite of inBites(keys.filter(key => !lists.has(key)))) {
		const found = await readRelayStore("followLists", [bite], 10000);
		if (found == null) return false;
		found.forEach(({ key, follows }) => lists.set(key, follows));
	}
	return true;
};

const keep = async (doubts: Doubt[], run: DoubtRun): Promise<void> => {
	const pool = await connect("doubts");
	for (const doubt of doubts) {
		await dbUpsert("doubts", { originid: doubt.id, family: doubt.family, signs: doubt.signs.join(","), reasons: JSON.stringify(doubt.reasons), lookedat: run.at }, ["originid"]);
	}
	await pool.query("DELETE FROM doubts WHERE lookedat <> ?", [run.at]);
	await dbUpsert("jobstate", { name: JOB, state: JSON.stringify(run), done: 0, paused: 0 }, ["name"]);
};

/** Looks at every address. Without the events in LMDB, only at how they registered. */
const lookForDoubts = async (): Promise<boolean> => {
	if (looking) return false;
	looking = true;
	const started = Date.now();
	try {
		const accounts = await readAccounts();
		const roots = [...new Set([...accounts.filter(account => account.admin).map(account => account.key), String(getConfig(null, ["server", "pubkey"]) || "")])].filter(key => HEX64.test(key));
		const lists = new Map<string, string[]>();
		const relay = isServingFromStore();
		if (relay && !(await readLists(roots, lists) && await readLists([...new Set(roots.flatMap(root => lists.get(root) || []))], lists))) return false;
		const signs = relay ? await readSigns([...new Set(accounts.map(account => account.key))]) : { reports: [], mutes: [], notes: [], abouts: [] };
		if (signs == null) return false;
		const trust = buildTrust(roots, lists);
		const doubts = findDoubts(accounts, signs, trust);
		await keep(doubts, { at: Math.floor(started / 1000), accounts: accounts.length, admins: trust.roots.size, followed: trust.followed.size, known: trust.known.size });
		logger.info(`lookForDoubts - ${doubts.length} of ${accounts.length} addresses in doubt, ${Date.now() - started} ms`);
		return true;
	} catch (error) {
		logger.error(`lookForDoubts - Could not look at the addresses: ${error}`);
		return false;
	} finally {
		looking = false;
	}
};

const lastRun = async (): Promise<DoubtRun | null> => {
	try {
		return JSON.parse(String(await dbSelect("SELECT state FROM jobstate WHERE name = ?", "state", [JOB]) || "null"));
	} catch {
		return null;
	}
};

/** Once a day, counted from the last time and not from the start of the server. */
const startDoubts = (): void => {
	const next = async (): Promise<void> => {
		if (isModuleEnabled("nostraddress", "") && getConfig(null, ["security", "doubts", "enabled"]) != false && Date.now() - ((await lastRun())?.at || 0) * 1000 >= DAY_MS) await lookForDoubts();
	};
	setTimeout(next, FIRST_MS).unref();
	setInterval(next, 60 * 60 * 1000).unref();
};

type DoubtRow = { id: number; name: string; domain: string; at: number; family: string; signs: FamilySign[]; reasons: DoubtReason[] };

// Checked, switched off or gone since the last look: nothing left to decide.
const WAITING = "doubts INNER JOIN registered ON registered.id = doubts.originid AND registered.checked = 0 AND registered.active = 1";

/** The addresses in doubt that nobody has decided about. */
const readDoubts = async (): Promise<{ run: DoubtRun | null; rows: DoubtRow[] }> => {
	const [run, rows] = await Promise.all([lastRun(), dbMultiSelect(
		["registered.id AS id", "registered.username AS username", "registered.domain AS domain", "UNIX_TIMESTAMP(registered.date) AS at", "doubts.family AS family", "doubts.signs AS signs", "doubts.reasons AS reasons"],
		WAITING, "1 = 1 ORDER BY registered.date DESC", [], false)]);
	return { run, rows: rows.map(row => ({
		id: Number(row.id), name: String(row.username), domain: String(row.domain), at: Number(row.at) || 0,
		family: String(row.family), signs: String(row.signs).split(",").filter(Boolean) as FamilySign[], reasons: JSON.parse(String(row.reasons || "[]")),
	})) };
};

/** How many decisions wait: a family is one. */
const countDoubts = async (): Promise<{ families: number; alone: number }> => {
	const row = (await dbMultiSelect(["COUNT(DISTINCT NULLIF(doubts.family, '')) AS families", "COALESCE(SUM(doubts.family = ''), 0) AS alone"], WAITING, "1 = 1", [], false))[0];
	return { families: Number(row?.families) || 0, alone: Number(row?.alone) || 0 };
};

export { countDoubts, lookForDoubts, readDoubts, startDoubts };
export type { DoubtRow };
