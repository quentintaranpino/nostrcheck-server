import type { AccountUploads } from "../../interfaces/account.js";
import { chartTop, dayKey, rangeStarts, uploadsByRange } from "./account.js";
import type { Range } from "./account.js";
import { kindName } from "./event-kinds.js";

// What the relay counts (lib/relay/usage.ts) and how Dashboard > Usage says it. No
// database here, so it can be tested.

// "connections", "messages" and "bytes" are by app. "refused" and "hit" are "code app":
// the messages refused, and the connections that got at least one. "live", "asked" and "sent"
// are by kind of event: characters sent as they arrive, the ones of answers, and how many events.
// Once a minute, "open" adds the connections open by app and "samples" one: dividing them gives the
// average. "peak" is the most there were at once.
type UsageKind = "open" | "samples" | "peak" | "connections" | "messages" | "bytes" | "refused" | "hit" | "live" | "asked" | "sent";
type UsageRow = { day: string; kind: UsageKind; name: string; amount: number };
type UsageApp = { name: string; open: number; connections: number; messages: number; bytes: number; refused: number };
// An average for each bar, and the most at once.
type UsageOpen = { bars: AccountUploads[]; average: number; peak: number; since: string };
type UsageEvent = { name: string; passing: boolean; sent: number; live: number; asked: number; total: number };
type Refusal = {
	code: string;
	match: RegExp;
	label: string;
	// What it means, and whether there is something to do.
	help: string;
	// The setting behind it: section and key.
	setting?: [string, string];
	// Part of how Nostr works, nothing to look at.
	normal?: boolean;
};
type UsageReason = Refusal & { messages: number; connections: number; app: string; share: number };

// The first that fits what the client was told.
const REFUSALS: Refusal[] = [
	{ code: "signin", match: /^auth-required: (?!this event)/, label: "Asked to sign in", help: "The app signs in and asks again.", normal: true },
	{ code: "older", match: /^duplicate:|^rejected: replaceable/, label: "Older version", help: "There is a newer one here already.", normal: true },
	{ code: "deleted", match: /deleted by its author|asked to vanish/, label: "Deleted by its author", help: "Somebody sends it again.", normal: true },
	{ code: "messages", match: /^rate-limited: too many messages/, label: "Too many messages", help: "At once or in a minute. If it is an app people use, raise it.", setting: ["security", "security.relay.maxMessageBurst"] },
	{ code: "dms", match: /too many direct messages/, label: "Too many DMs in a day", help: "Usually somebody sending spam.", setting: ["relay", "relay.dmMaxPerDay"] },
	{ code: "old", match: /too many old events/, label: "Too many old events at once", help: "An app copying a whole history here. It can go on later." },
	{ code: "answers", match: /too many requests being answered/, label: "Too many questions at once", help: "It goes with the subscriptions per connection.", setting: ["relay", "relay.limitation.max_subscriptions"] },
	{ code: "busy", match: /relay is busy/, label: "The relay was busy", help: "Every day means the server is short of power." },
	{ code: "subscriptions", match: /open subscriptions|subscription limit|syncs at once/, label: "Too many open subscriptions", help: "The app doesn't close the ones it has finished with.", setting: ["relay", "relay.limitation.max_subscriptions"] },
	{ code: "filters", match: /too many filters/, label: "Too many filters in a question", help: "If it is an app people use, raise it.", setting: ["relay", "relay.limitation.max_filters"] },
	{ code: "subid", match: /subscription id/i, label: "Wrong subscription ID", help: "Empty or too long.", setting: ["relay", "relay.limitation.max_subid_length"] },
	{ code: "message", match: /message too large/, label: "Message too long", help: "Often a list of people with thousands of them.", setting: ["relay", "relay.limitation.max_message_length"] },
	{ code: "content", match: /content too large/, label: "Content too long", help: "Long articles, or files inside a note.", setting: ["relay", "relay.limitation.max_content_length"] },
	{ code: "tags", match: /too many tags/, label: "Too many tags", help: "Often a list of people with thousands of them.", setting: ["relay", "relay.limitation.max_event_tags"] },
	{ code: "tagnames", match: /invalid tags:/, label: "Tags that are not allowed", help: "Your list leaves them out.", setting: ["relay", "relay.tags"] },
	{ code: "work", match: /^pow:/, label: "Not enough proof of work", help: "Few apps do it.", setting: ["relay", "relay.limitation.min_pow_difficulty"] },
	{ code: "members", match: /not a member/, label: "Not a member", help: "Only members can publish here.", setting: ["relay", "relay.limitation.restricted_writes"] },
	{ code: "protected", match: /published by its author|protected event/, label: "Protected event", help: "Only its author can send it." },
	{ code: "banned", match: /banned|removed from the relay|forbidden|inactive ip/, label: "Banned or removed", help: "By you, or by the automatic bans." },
	{ code: "expired", match: /expired/, label: "Expired event", help: "Its author gave it a date to disappear." },
	{ code: "date", match: /timestamp is not valid/, label: "Too old, or from the future", help: "Often a phone or computer with the wrong time.", setting: ["relay", "relay.limitation.created_at_upper_limit"] },
	{ code: "signature", match: /hash is not valid|signature is not valid/, label: "Wrong signature", help: "Broken or changed on the way." },
	{ code: "off", match: /module is not active/, label: "The relay was off", help: "In Settings > Modules." },
	{ code: "error", match: /^error: (?!malformed|unknown|unsupported|AUTH)/, label: "It failed here", help: "Look at Dashboard > Logs." },
	{ code: "malformed", match: /^(invalid|unsupported|error):/, label: "Badly written", help: "Not what Nostr asks for. It is up to whoever makes the app." },
	{ code: "other", match: /./, label: "Another reason", help: "For example, one of your plugins." },
];

/** The code of a refusal by what the client was told. */
const refusalCode = (text: string): string => REFUSALS.find(refusal => refusal.match.test(text))?.code || "other";

const ROBOT = /[\w.-]*(?:bot|crawl|spider)[\w.-]*/i;
const UNKNOWN_APP = "Not said";
const OTHER_APPS = "Others";

/**
 * Who a connection comes from: a robot by its name, then the site, then the app. It is what
 * they say of themselves, never an address.
 * @param worker - Site of the Cloudflare Worker, "" if it isn't one.
 */
const appOf = (agent: string | undefined, origin: string | undefined, worker: string = ""): string => {
	const said = agent || "";
	const robot = ROBOT.exec(said)?.[0];
	if (robot) return robot.slice(0, 40);
	if (worker) return worker.slice(0, 80);
	if (origin && /^(chrome|moz|safari-web)-extension:/.test(origin)) return "Browser extensions";
	try {
		const url = new URL(origin || "");
		const host = url.hostname.toLowerCase().replace(/^www\./, "");
		if (/^[a-z0-9.-]{1,80}$/.test(host)) return host;
	} catch { /* No site: an app, or a server. */ }
	if (/^Mozilla\//.test(said)) return "A browser";
	return /^[\w.-]{2,40}/.exec(said)?.[0] || UNKNOWN_APP;
};

const splitName = (name: string): [string, string] => {
	const at = name.indexOf(" ");
	return at == -1 ? [name, UNKNOWN_APP] : [name.slice(0, at), name.slice(at + 1)];
};
const isNormal = (code: string): boolean => REFUSALS.find(refusal => refusal.code == code)?.normal == true;

const sumOf = (rows: UsageRow[], kind: UsageKind): number => rows.reduce((sum, row) => sum + (row.kind == kind ? row.amount : 0), 0);

/** What each app did, the one with more connections first. The refusals that are normal don't count. */
const usageApps = (rows: UsageRow[]): UsageApp[] => {
	const samples = sumOf(rows, "samples");
	const apps = new Map<string, UsageApp>();
	const appRow = (name: string): UsageApp => {
		const row = apps.get(name) || { name, open: 0, connections: 0, messages: 0, bytes: 0, refused: 0 };
		apps.set(name, row);
		return row;
	};
	for (const row of rows) {
		if (row.kind == "connections" || row.kind == "messages" || row.kind == "bytes") appRow(row.name)[row.kind] += row.amount;
		if (row.kind == "open" && samples > 0) appRow(row.name).open += row.amount / samples;
		if (row.kind != "refused") continue;
		const [code, app] = splitName(row.name);
		if (!isNormal(code)) appRow(app).refused += row.amount;
	}
	return [...apps.values()].sort((a, b) => b.connections - a.connections || b.open - a.open || b.bytes - a.bytes || a.name.localeCompare(b.name));
};

/** Why messages were refused, the most common first, and the app that gets each one the most. */
const usageReasons = (rows: UsageRow[]): UsageReason[] => {
	const reasons = new Map<string, { messages: number; connections: number; apps: Map<string, number> }>();
	for (const row of rows) {
		if (row.kind != "refused" && row.kind != "hit") continue;
		const [code, app] = splitName(row.name);
		const reason = reasons.get(code) || { messages: 0, connections: 0, apps: new Map<string, number>() };
		reasons.set(code, reason);
		if (row.kind == "hit") { reason.connections += row.amount; continue; }
		reason.messages += row.amount;
		reason.apps.set(app, (reason.apps.get(app) || 0) + row.amount);
	}
	return REFUSALS.flatMap(refusal => {
		const found = reasons.get(refusal.code);
		if (!found || found.messages == 0) return [];
		const [app, most] = [...found.apps].sort((a, b) => b[1] - a[1])[0];
		return [{ ...refusal, messages: found.messages, connections: found.connections, app, share: most / found.messages }];
	}).sort((a, b) => b.messages - a.messages);
};

/** Which events take the data, the most first. */
const usageEvents = (rows: UsageRow[]): UsageEvent[] => {
	const events = new Map<string, UsageEvent>();
	for (const row of rows) {
		if (row.kind != "live" && row.kind != "asked" && row.kind != "sent") continue;
		const kind = Number(row.name);
		const known = Number.isInteger(kind);
		const event = events.get(row.name) || { name: known ? kindName(kind) : row.name, passing: kind >= 20000 && kind < 30000, sent: 0, live: 0, asked: 0, total: 0 };
		events.set(row.name, event);
		event[row.kind] += row.amount;
		if (row.kind != "sent") event.total += row.amount;
	}
	return [...events.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
};

/** Bars of one kind. For "bytes" the height is the bytes. */
const usageBars = (rows: UsageRow[], kind: UsageKind, range: Range, now: Date): AccountUploads[] => uploadsByRange(
	rows.filter(row => row.kind == kind && (kind != "refused" || !isNormal(splitName(row.name)[0]))).map(row => ({ day: row.day, files: row.amount, bytes: 0 })), range, now);

/** How many connections were open at once. In each bar `files` is the average and `bytes` the most. */
const usageOpen = (rows: UsageRow[], range: Range, now: Date): UsageOpen => {
	const [open, samples] = (["open", "samples"] as const).map(kind => usageBars(rows, kind, range, now));
	const starts = rangeStarts(range, now).map(dayKey);
	const bars = open.map((bar, i) => {
		const peaks = rows.filter(row => row.kind == "peak" && row.day >= starts[i] && (i == starts.length - 1 || row.day < starts[i + 1]));
		return { ...bar, files: samples[i].files > 0 ? Math.round(bar.files / samples[i].files) : 0, bytes: Math.max(0, ...peaks.map(row => row.amount)) };
	});
	const all = sumOf(rows, "samples");
	return {
		bars,
		average: all > 0 ? Math.round(sumOf(rows, "open") / all) : 0,
		peak: Math.max(0, ...bars.map(bar => bar.bytes)),
		since: rows.filter(row => row.kind == "samples").map(row => row.day).sort()[0] || "",
	};
};

/** Top of a scale of sizes: round in the unit it is read in. */
const bytesTop = (max: number): number => {
	const unit = 1024 ** Math.min(4, Math.max(0, Math.floor(Math.log2(Math.max(1, max)) / 10)));
	return chartTop(max / unit) * unit;
};

export { OTHER_APPS, REFUSALS, appOf, bytesTop, refusalCode, usageApps, usageBars, usageEvents, usageOpen, usageReasons };
export type { UsageApp, UsageEvent, UsageKind, UsageOpen, UsageReason, UsageRow };
