import crypto from "crypto";
import { Event, Filter } from "nostr-tools";
import { AccountSigns, Doubt, DoubtAccount, DoubtDecision, DoubtRow, DoubtRun, FamilySign } from "../interfaces/doubts.js";
import { HEX64 } from "../interfaces/nostr.js";
import { LISTED_ROW, PENDING_ROW } from "./accounts.js";
import { LAST_NOTES, joinSigns, namedKeys, newestOfEach, signsFrom } from "./accountsigns.js";
import { getConfig, isModuleEnabled, isOwnHost } from "./config/core.js";
import { connect, dbMultiSelect, dbSelect, dbUpdateByIds, dbUpsert } from "./database/core.js";
import { buildTrust, describeDoubt, findDoubts, judge } from "./doubtrules.js";
import { logger } from "./logger.js";
import { publicRelays } from "./nostr/core.js";
import { clearAddressCache } from "./nostr/NIP05.js";
import { OtherRelays, openRelays } from "./nostr/otherrelays.js";
import { askModel, isModelSet, modelOf } from "./moderation/llm.js";
import { isServingFromStore, queryRelayStore, readRelayStore } from "./relay/store/shadow.js";

// Looks over the addresses once a day, the old ones too, and keeps the ones in doubt for the
// dashboard. The reading goes in small bites on the threads of the web pages, and little by
// little from a few other relays: this one alone knows little of most people. What an admin
// decides stays: the ones switched off help to recognise the next ones.

const JOB = "doubts";
const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_MS = 10 * 60 * 1000;
const BITE = 50;
// Of the other relays. Half the notes tell the same and are half the traffic.
const OTHER_NOTES = 30;
const REPORTS_DAYS = 365;
const NO_SIGNS: AccountSigns = { reports: [], mutes: [], notes: [], profiles: [] };

let looking = false;
let asking = false;

const inBites = <T>(items: T[], size: number = BITE): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

const openOthers = async (): Promise<OtherRelays> => {
	const urls = getConfig(null, ["security", "doubts", "relays"]);
	const open = await publicRelays(Array.isArray(urls) ? urls.map(String) : []);
	return openRelays(open.filter(url => !isOwnHost(new URL(url).hostname)));
};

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

type Lists = Map<string, { follows: string[]; at: number }>;

/** Who these keys follow, the newest list of each. False when this relay left some without answer. */
const readLists = async (keys: string[], lists: Lists, relay: boolean, others: OtherRelays): Promise<boolean> => {
	const add = (key: string, follows: string[], at: number): void => { if (at > (lists.get(key)?.at || 0)) lists.set(key, { follows, at }); };
	if (relay) for (const bite of inBites(keys)) {
		const found = await readRelayStore("followLists", [bite], 10000);
		if (found == null) return false;
		found.forEach(({ key, follows, at }) => add(key, follows, at));
	}
	if (others.alive() > 0) for (const bite of inBites(keys, 20)) {
		newestOfEach(await others.ask([{ kinds: [3], authors: bite, limit: bite.length }])).forEach(event => add(event.pubkey, namedKeys(event), event.created_at));
	}
	return true;
};

/** What the other relays know of these keys. */
const askOthers = async (keys: string[], others: OtherRelays): Promise<AccountSigns> => {
	const all: AccountSigns = { reports: [], mutes: [], notes: [], profiles: [] };
	const since = Math.floor(Date.now() / 1000) - REPORTS_DAYS * DAY_MS / 1000;
	const read = async (size: number, filters: (bite: string[]) => Filter[]): Promise<void> => {
		for (const bite of inBites(keys, size)) {
			if (others.alive() == 0) return;
			const signs = signsFrom(await others.ask(filters(bite)), bite);
			all.reports.push(...signs.reports);
			all.notes.push(...signs.notes);
			all.profiles.push(...signs.profiles);
		}
	};
	await read(100, bite => [{ kinds: [0], authors: bite, limit: bite.length }, { kinds: [1984], "#p": bite, since, limit: 500 }]);
	await read(10, bite => bite.map(key => ({ kinds: [1], authors: [key], limit: OTHER_NOTES })));
	return all;
};

/** Who mutes them. The lists are long, so only of the ones something was found of. */
const askMutes = async (keys: string[], others: OtherRelays): Promise<AccountSigns> => {
	const mutes: AccountSigns["mutes"] = [];
	for (const bite of inBites(keys, 10)) if (others.alive() > 0) mutes.push(...signsFrom(await others.ask([{ kinds: [10000], "#p": bite, limit: 500 }]), bite).mutes);
	return { ...NO_SIGNS, mutes };
};

const keep = async (doubts: Doubt[], run: DoubtRun): Promise<void> => {
	const pool = await connect("doubts");
	for (const doubt of doubts) {
		await dbUpsert("doubts", { originid: doubt.id, family: doubt.family, signs: doubt.signs.join(","), reasons: JSON.stringify(doubt.reasons), gone: doubt.gone, notes: doubt.notes, followers: doubt.followers, lookedat: run.at }, ["originid"]);
	}
	// Decided before this look and in doubt again: somebody has to see it.
	await pool.query("UPDATE doubts SET decision = '', why = '' WHERE lookedat = ? AND decision <> '' AND decidedat < ?", [run.at, run.at]);
	await pool.query("DELETE FROM doubts WHERE (lookedat <> ? AND decision = '') OR originid NOT IN (SELECT id FROM registered)", [run.at]);
	await dbUpsert("jobstate", { name: JOB, state: JSON.stringify(run), done: 0, paused: 0 }, ["name"]);
};

/** Looks at every address. Without the events in LMDB, only at how they registered and at what other relays know. */
const lookForDoubts = async (): Promise<boolean> => {
	if (looking) return false;
	looking = true;
	const started = Date.now();
	let others: OtherRelays | null = null;
	try {
		const accounts = await readAccounts();
		const roots = [...new Set([...accounts.filter(account => account.admin).map(account => account.key), String(getConfig(null, ["server", "pubkey"]) || "")])].filter(key => HEX64.test(key));
		others = await openOthers();
		const lists: Lists = new Map();
		const relay = isServingFromStore();
		if (!await readLists(roots, lists, relay, others)) return false;
		const followed = [...new Set(roots.flatMap(root => lists.get(root)?.follows || []))].filter(key => !roots.includes(key));
		if (!await readLists(followed, lists, relay, others)) return false;
		const trust = buildTrust(roots, new Map([...lists].map(([key, { follows }]) => [key, follows])));

		const keys = [...new Set(accounts.map(account => account.key))];
		const own = relay ? await readSigns(keys) : NO_SIGNS;
		if (own == null) return false;
		let signs = joinSigns(own, await askOthers(keys, others));
		const noticed = judge(accounts, signs, trust, 0.5);
		signs = joinSigns(signs, await askMutes(accounts.filter(account => noticed.has(account.id)).map(account => account.key), others));
		const doubts = findDoubts(accounts, signs, trust);
		await keep(doubts, { at: Math.floor(started / 1000), accounts: accounts.length, admins: trust.roots.size, followed: trust.followed.size, known: trust.known.size, relays: others.alive() });
		logger.info(`lookForDoubts - ${doubts.length} of ${accounts.length} addresses in doubt, ${Date.now() - started} ms`);
		return true;
	} catch (error) {
		logger.error(`lookForDoubts - Could not look at the addresses: ${error}`);
		return false;
	} finally {
		others?.close();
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
			"doubts.family AS family", "doubts.signs AS signs", "doubts.reasons AS reasons", "doubts.gone AS gone", "doubts.notes AS notes", "doubts.followers AS followers", "doubts.decision AS decision", "doubts.why AS why", "doubts.decidedat AS decidedat", "doubts.verdict AS verdict", "doubts.opinion AS opinion", "doubts.asked AS asked",
			"(SELECT COUNT(*) FROM mediafiles WHERE mediafiles.pubkey = registered.hex) AS files"],
		JOINED, `(${WAITING}) OR (${DECIDED} AND doubts.decidedat > ?) ORDER BY registered.date DESC`, [Math.floor(Date.now() / 1000) - DECIDED_DAYS * DAY_MS / 1000], false)]);
	return { run, rows: rows.map(row => ({
		id: Number(row.id), hex: String(row.hex), name: String(row.username), domain: String(row.domain), at: Number(row.at) || 0,
		family: Number(row.family) || 0, signs: String(row.signs).split(",").filter(Boolean) as FamilySign[], reasons: JSON.parse(String(row.reasons || "[]")),
		gone: Number(row.gone) || 0, notes: Number(row.notes) || 0, followers: Number(row.followers) || 0, files: Number(row.files) || 0,
		decision: String(row.decision) as DoubtDecision, why: String(row.why), decidedAt: Number(row.decidedat) || 0,
		verdict: String(row.verdict), opinion: String(row.opinion), asked: String(row.asked),
	})) };
};

const VERDICTS = ["person", "robot", "spam", "scam", "impersonation", "unsure"];
// The model is down or out of questions: the rest waits for the next hour.
const MOST_FAILED = 3;
const GROUP_NOTES = 5;

/** Their profiles and last notes, from here and from the other relays, for the summary. */
const describe = async (rows: DoubtRow[], others: OtherRelays): Promise<string> => {
	const relay = isServingFromStore();
	const each = Math.max(GROUP_NOTES, Math.floor(LAST_NOTES / rows.length));
	const events = new Map<string, Event>();
	for (const bite of inBites(rows.map(row => row.hex), 10)) {
		const filters: Filter[] = [{ kinds: [0], authors: bite, limit: bite.length }, ...bite.map(key => ({ kinds: [1], authors: [key], limit: each }))];
		const answer = relay ? await queryRelayStore(filters, bite.length * (each + 1)) : null;
		for (const event of [...(answer?.status == "success" ? answer.events : []), ...await others.ask(filters)]) events.set(event.id, event);
	}
	const all = [...events.values()];
	const profiles = new Map(newestOfEach(all.filter(event => event.kind == 0)).map(event => [event.pubkey, event.content]));
	const notes = all.filter(event => event.kind == 1).sort((a, b) => b.created_at - a.created_at);
	return describeDoubt(rows, profiles, relay || others.alive() > 0 ? rows.length == 1 ? notes.slice(0, LAST_NOTES) : notes : null);
};

/** Asks the AI model about the ones in doubt, once while nothing changes. It is an opinion for the admin, it decides nothing. */
const askAboutDoubts = async (): Promise<void> => {
	const model = modelOf("people");
	if (asking || !isModelSet(model)) return;
	asking = true;
	let others: OtherRelays | null = null;
	try {
		const groups = new Map<string, DoubtRow[]>();
		for (const row of (await readDoubts()).rows) if (row.decision == "") {
			const key = row.family > 0 ? `g${row.family}` : `a${row.id}`;
			groups.set(key, [...groups.get(key) || [], row]);
		}
		const pool = await connect("doubts");
		let failed = 0, answered = 0;
		for (const [key, rows] of groups) {
			const reported = rows.length == 1 ? rows[0].reasons.map(reason => `${reason.code}${reason.code == "reports" ? reason.at : ""}`) : [];
			const about = crypto.createHash("sha256").update(JSON.stringify([key, reported, model.guide, model.name])).digest("hex");
			const known = rows.find(row => row.asked == about);
			others = others || (known ? null : await openOthers());
			const said = known || !others ? { answer: known?.verdict || "", why: known?.opinion || "" } : await askModel(model, VERDICTS, await describe(rows, others));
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
		others?.close();
		asking = false;
	}
};

/** How many decisions wait: a family is one. */
const countDoubts = async (): Promise<{ families: number; alone: number }> => {
	const row = (await dbMultiSelect(["COUNT(DISTINCT NULLIF(doubts.family, 0)) AS families", "COALESCE(SUM(doubts.family = 0), 0) AS alone"], JOINED, WAITING, [], false))[0];
	return { families: Number(row?.families) || 0, alone: Number(row?.alone) || 0 };
};

/** How many addresses nobody has checked and have nothing odd. */
const countUnchecked = async (): Promise<number> => {
	const row = (await dbMultiSelect(["COUNT(*) AS total"], "registered", `checked = 0 AND ${LISTED_ROW} AND id NOT IN (SELECT originid FROM doubts WHERE decision = '')`, [], false))[0];
	return Number(row?.total) || 0;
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

export { countDoubts, countUnchecked, decideDoubts, lookForDoubts, readDoubts, startDoubts };
