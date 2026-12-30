import crypto from "crypto";
import { AccountSigns, Doubt, DoubtAccount, DoubtDecision, DoubtRow, DoubtRun, FamilySign, reasonNames, signWords } from "../interfaces/doubts.js";
import { HEX64 } from "../interfaces/nostr.js";
import { LISTED_ROW, PENDING_ROW } from "./accounts.js";
import { getConfig, isModuleEnabled } from "./config/core.js";
import { connect, dbMultiSelect, dbSelect, dbUpdateByIds, dbUpsert } from "./database/core.js";
import { buildTrust, findDoubts } from "./doubtrules.js";
import { logger } from "./logger.js";
import { clearAddressCache } from "./nostr/NIP05.js";
import { askModel, isModelSet } from "./moderation/llm.js";
import { readProfiles } from "./relay/webevents.js";
import { isServingFromStore, queryRelayStore, readRelayStore } from "./relay/store/shadow.js";

// Looks over the addresses once a day, the old ones too, and keeps the ones in doubt for the
// dashboard. The reading goes in small bites on the threads of the web pages. What an admin
// decides stays: the ones switched off help to recognise the next ones.

const JOB = "doubts";
const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_MS = 10 * 60 * 1000;
const BITE = 50;

let looking = false;
let asking = false;

const inBites = <T>(items: T[]): T[][] => Array.from({ length: Math.ceil(items.length / BITE) }, (_, i) => items.slice(i * BITE, (i + 1) * BITE));

const readAccounts = async (): Promise<DoubtAccount[]> => {
	const now = Math.floor(Date.now() / 1000);
	const rows = await dbMultiSelect(
		["registered.id AS id", "LOWER(hex) AS hex", "username", "UNIX_TIMESTAMP(date) AS at", "allowed", "checked", "doubts.decidedat AS decidedat", `IF(${LISTED_ROW}, 0, 1) AS gone`,
			"EXISTS (SELECT 1 FROM transactions WHERE transactions.id = registered.transactionid AND transactions.paid = 1) AS paid"],
		"registered LEFT JOIN doubts ON doubts.originid = registered.id", `NOT ${PENDING_ROW} ORDER BY registered.id`, [], false);
	return rows.map(row => ({
		id: Number(row.id), key: String(row.hex), name: String(row.username), at: Number(row.at) || 0,
		admin: Number(row.allowed) == 1, paid: Number(row.paid) == 1, gone: Number(row.gone) == 1,
		// Checked somewhere else has no date: all there is until now was seen.
		fine: Number(row.checked) == 1 ? Number(row.decidedat) || now : 0,
	})).filter(account => HEX64.test(account.key));
};

/** The answer of the relay for all these keys, null when it left some without. */
const readSigns = async (keys: string[]): Promise<AccountSigns | null> => {
	const all: AccountSigns = { reports: [], mutes: [], notes: [], profiles: [] };
	for (const bite of inBites(keys)) {
		const signs = await readRelayStore("accountSigns", [bite], 10000);
		if (signs == null) return null;
		all.reports.push(...signs.reports);
		all.mutes.push(...signs.mutes);
		all.notes.push(...signs.notes);
		all.profiles.push(...signs.profiles);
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
		await dbUpsert("doubts", { originid: doubt.id, family: doubt.family, signs: doubt.signs.join(","), reasons: JSON.stringify(doubt.reasons), gone: doubt.gone, notes: doubt.notes, lookedat: run.at }, ["originid"]);
	}
	// Decided before this look and in doubt again: somebody has to see it.
	await pool.query("UPDATE doubts SET decision = '', why = '' WHERE lookedat = ? AND decision <> '' AND decidedat < ?", [run.at, run.at]);
	await pool.query("DELETE FROM doubts WHERE (lookedat <> ? AND decision = '') OR originid NOT IN (SELECT id FROM registered)", [run.at]);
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
		const signs = relay ? await readSigns([...new Set(accounts.map(account => account.key))]) : { reports: [], mutes: [], notes: [], profiles: [] };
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

/** Turned off: the suspicions go, what was decided stays. */
const forget = async (): Promise<void> => {
	if (await lastRun() == null) return;
	const pool = await connect("doubts");
	await pool.query("DELETE FROM doubts WHERE decision = ''");
	await pool.query("DELETE FROM jobstate WHERE name = ?", [JOB]);
};

/** Once a day, counted from the last time and not from the start of the server. */
const startDoubts = (): void => {
	const next = async (): Promise<void> => {
		if (!isModuleEnabled("nostraddress", "")) return;
		if (getConfig(null, ["security", "doubts", "enabled"]) == false) await forget();
		else {
			if (Date.now() - ((await lastRun())?.at || 0) * 1000 >= DAY_MS) await lookForDoubts();
			if (getConfig(null, ["security", "doubts", "type"]) == "llm") await askAboutDoubts();
		}
	};
	setTimeout(next, FIRST_MS).unref();
	setInterval(next, 60 * 60 * 1000).unref();
};

const JOINED = "doubts INNER JOIN registered ON registered.id = doubts.originid";
// Checked, switched off or banned somewhere else since the last look: nothing left to decide.
const WAITING = `doubts.decision = '' AND (registered.checked = 0 OR doubts.decidedat > 0) AND ${LISTED_ROW}`;
const DECIDED = "((doubts.decision = 'fine' AND registered.checked = 1) OR (doubts.decision = 'off' AND registered.active = 0))";
const DECIDED_DAYS = 30;

/** The addresses in doubt that nobody has decided about, and the last decisions. */
const readDoubts = async (): Promise<{ run: DoubtRun | null; rows: DoubtRow[] }> => {
	const [run, rows] = await Promise.all([lastRun(), dbMultiSelect(
		["registered.id AS id", "LOWER(registered.hex) AS hex", "registered.username AS username", "registered.domain AS domain", "UNIX_TIMESTAMP(registered.date) AS at",
			"doubts.family AS family", "doubts.signs AS signs", "doubts.reasons AS reasons", "doubts.gone AS gone", "doubts.notes AS notes", "doubts.decision AS decision", "doubts.why AS why", "doubts.decidedat AS decidedat", "doubts.verdict AS verdict", "doubts.opinion AS opinion", "doubts.asked AS asked",
			"(SELECT COUNT(*) FROM mediafiles WHERE mediafiles.pubkey = registered.hex) AS files"],
		JOINED, `(${WAITING}) OR (${DECIDED} AND doubts.decidedat > ?) ORDER BY registered.date DESC`, [Math.floor(Date.now() / 1000) - DECIDED_DAYS * DAY_MS / 1000], false)]);
	return { run, rows: rows.map(row => ({
		id: Number(row.id), hex: String(row.hex), name: String(row.username), domain: String(row.domain), at: Number(row.at) || 0,
		family: Number(row.family) || 0, signs: String(row.signs).split(",").filter(Boolean) as FamilySign[], reasons: JSON.parse(String(row.reasons || "[]")),
		gone: Number(row.gone) || 0, notes: Number(row.notes) || 0, files: Number(row.files) || 0,
		decision: String(row.decision) as DoubtDecision, why: String(row.why), decidedAt: Number(row.decidedat) || 0,
		verdict: String(row.verdict), opinion: String(row.opinion), asked: String(row.asked),
	})) };
};

const VERDICTS = ["person", "robot", "spam", "scam", "impersonation", "unsure"];
const ASKED_MEMBERS = 20;
const ASKED_NOTES = 10;
// The model is down or out of questions: the rest waits for the next hour.
const MOST_FAILED = 3;

/** What the model reads of a group, or of one alone: only what is public. */
const describe = async (rows: DoubtRow[]): Promise<string> => {
	const some = rows.slice(0, ASKED_MEMBERS);
	const profiles = await readProfiles(some.map(row => row.hex));
	const people = some.map(row => `Address ${row.name}@${row.domain}, registered ${new Date(row.at * 1000).toISOString().slice(0, 16)}. Profile ${(profiles.get(row.hex) || "none").slice(0, 500)}`);
	const answer = isServingFromStore() ? await queryRelayStore([{ kinds: [1], authors: some.map(row => row.hex), limit: ASKED_NOTES }], ASKED_NOTES) : null;
	const notes = answer?.status == "success" ? answer.events.map(event => `Note ${event.content.slice(0, 300)}`) : [];
	return [`${rows.length} ${rows.length == 1 ? "address" : "addresses that look made by the same hand"}.`, `Why they are in doubt. ${[...new Set(rows.flatMap(row => [...row.signs.map(sign => signWords[sign]), ...row.reasons.map(reason => reasonNames[reason.code])]))].join(". ")}.`, ...people, ...notes].join("\n");
};

/** Asks the AI model about the ones in doubt, once while nothing changes. It is an opinion for the admin, it decides nothing. */
const askAboutDoubts = async (): Promise<void> => {
	if (asking || !isModelSet()) return;
	asking = true;
	try {
		const guide = String(getConfig(null, ["security", "doubts", "guide"]) || "");
		const groups = new Map<string, DoubtRow[]>();
		for (const row of (await readDoubts()).rows) if (row.decision == "") {
			const key = row.family > 0 ? `g${row.family}` : `a${row.id}`;
			groups.set(key, [...groups.get(key) || [], row]);
		}
		const pool = await connect("doubts");
		let failed = 0, answered = 0;
		for (const [key, rows] of groups) {
			const reported = rows.length == 1 ? rows[0].reasons.map(reason => `${reason.code}${reason.code == "reports" ? reason.at : ""}`) : [];
			const about = crypto.createHash("sha256").update(JSON.stringify([key, reported, guide, getConfig(null, ["security", "llm", "model"])])).digest("hex");
			const known = rows.find(row => row.asked == about);
			const said = known ? { answer: known.verdict, why: known.opinion } : await askModel(guide, VERDICTS, await describe(rows));
			if (said.answer == "") {
				if (++failed >= MOST_FAILED) break;
				continue;
			}
			if (!known) answered++;
			const rest = rows.filter(row => row.asked != about).map(row => row.id);
			if (rest.length > 0) await pool.query("UPDATE doubts SET verdict = ?, opinion = ?, asked = ? WHERE originid IN (?)", [said.answer, said.why, about, rest]);
		}
		if (answered + failed > 0) logger.info(`askAboutDoubts - ${answered} answered, ${failed} without an answer`);
	} catch (error) {
		logger.error(`askAboutDoubts - Could not ask the model: ${error}`);
	} finally {
		asking = false;
	}
};

/** How many decisions wait: a family is one. */
const countDoubts = async (): Promise<{ families: number; alone: number }> => {
	const row = (await dbMultiSelect(["COUNT(DISTINCT NULLIF(doubts.family, 0)) AS families", "COALESCE(SUM(doubts.family = 0), 0) AS alone"], JOINED, WAITING, [], false))[0];
	return { families: Number(row?.families) || 0, alone: Number(row?.alone) || 0 };
};

/**
 * Keeps what an admin decides about some addresses in doubt, or takes it back.
 * @param ids - Rows of registered. The ones that are not in doubt, or are an admin, are left alone.
 * @param decision - "fine" checks them, "off" switches them off, "" undoes the one they have.
 * @param why - Shown to the person when an address switched off tries to sign in.
 * @returns The rows that changed, and which field.
 */
const decideDoubts = async (ids: number[], decision: DoubtDecision, why: string): Promise<{ id: number; hex: string; field: "checked" | "active"; value: number }[]> => {
	if (ids.length == 0) return [];
	const rows = await dbMultiSelect(["registered.id AS id", "registered.hex AS hex", "registered.username AS username", "registered.domain AS domain", "doubts.decision AS decision"],
		JOINED, `registered.allowed = 0 AND ${decision == "" ? DECIDED : `(${WAITING})`} AND registered.id IN (${ids.map(() => "?").join(",")})`, ids, false);
	const changes = rows.map(row => {
		const isOff = (decision || row.decision) == "off";
		return { id: Number(row.id), hex: String(row.hex), field: isOff ? "active" as const : "checked" as const, value: isOff == (decision == "") ? 1 : 0 };
	});
	const done = new Set<number>();
	for (const field of ["active", "checked"] as const) {
		const some = changes.filter(change => change.field == field);
		if (some.length > 0) (await dbUpdateByIds("registered", { [field]: some[0].value }, some.map(change => change.id))).forEach(id => done.add(id));
	}
	const changed = changes.filter(change => done.has(change.id));
	if (changed.length == 0) return [];
	const pool = await connect("doubts");
	await pool.query("UPDATE doubts SET decision = ?, why = ?, decidedat = ? WHERE originid IN (?)", [decision, decision == "off" ? why : "", decision == "" ? 0 : Math.floor(Date.now() / 1000), changed.map(change => change.id)]);
	await clearAddressCache(rows.filter(row => done.has(Number(row.id))).map(row => ({ username: String(row.username), domain: String(row.domain) })));
	return changed;
};

export { countDoubts, decideDoubts, lookForDoubts, readDoubts, startDoubts };
