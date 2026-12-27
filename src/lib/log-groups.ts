import { LogGroup } from "../interfaces/logger.js";

const HOUR_MS = 60 * 60 * 1000;
const KEPT_LATEST = 5;
const KEPT_LENGTH = 1000;

interface Entry {
	id: number;
	severity: string;
	message: string;
	times: number;
	first: number;
	last: number;
	latest: { at: number; message: string }[];
	// How many in each hour of the last day.
	hours: Map<number, number>;
}

interface LogFilter { field: string; value: any }

/**
 * What a message says without the parts that change from one to the next: keys, addresses, files and numbers.
 * @param message - The message as written.
 */
const messageShape = (message: string): string => message
	.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>|]+/gi, "{url}")
	.replace(/\b(?:npub|nsec|note|nevent|naddr|nprofile)1[a-z0-9]+/gi, "{key}")
	.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "{id}")
	.replace(/\b[0-9a-f]{12,}\b/gi, "{id}")
	.replace(/(?:[0-9a-f]{0,4}:){3,7}[0-9a-f]{0,4}/gi, "{ip}")
	.replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "{ip}")
	.replace(/\d+(?:[.,]\d+)*/g, "{n}")
	.replace(/\s+/g, " ").trim().slice(0, 300);

const isError = (severity: string): boolean => severity == "ERROR" || severity == "FATAL";

/**
 * Keeps the messages of the log by what they say instead of one by one, so a flood of one
 * doesn't push the others out.
 * @param limit - Different messages kept. Over it, the one silent for longest goes.
 */
const createLogGroups = (limit: number) => {
	// In the order they were last written.
	const groups = new Map<string, Entry>();
	let lastId = 0;

	const add = (severity: string, message: string, at: number): void => {
		const key = `${severity} ${messageShape(message)}`;
		const short = message.trim().slice(0, KEPT_LENGTH);
		const entry: Entry = groups.get(key) || { id: ++lastId, severity, message: short, times: 0, first: at, last: at, latest: [], hours: new Map() };
		entry.message = short;
		entry.times++;
		entry.last = at;
		entry.latest.unshift({ at, message: short });
		if (entry.latest.length > KEPT_LATEST) entry.latest.pop();
		const hour = Math.floor(at / HOUR_MS);
		entry.hours.set(hour, (entry.hours.get(hour) || 0) + 1);
		for (const old of entry.hours.keys()) if (old < hour - 24) entry.hours.delete(old);
		groups.delete(key);
		groups.set(key, entry);
		if (groups.size > limit) groups.delete(groups.keys().next().value as string);
	};

	/**
	 * A page of them for the dashboard.
	 */
	const list = (offset: number, limit: number, order: string, sort: string, search: string, filter: LogFilter[]): { total: number; totalNotFiltered: number; rows: LogGroup[] } => {
		let found = [...groups.values()];
		const totalNotFiltered = found.length;
		const words = (search || "").trim().toLowerCase();
		if (words != "") found = found.filter(entry => entry.severity.toLowerCase().includes(words) || entry.latest.some(one => one.message.toLowerCase().includes(words)));
		for (const { field, value } of filter) {
			if (field != "severity") continue;
			const wanted = String(value).toUpperCase().split("||").map(word => word.trim());
			// A fatal one is an error too.
			found = found.filter(entry => wanted.includes(entry.severity) || (entry.severity == "FATAL" && wanted.includes("ERROR")));
		}

		const by: Record<string, (a: Entry, b: Entry) => number> = {
			id: (a, b) => a.id - b.id,
			severity: (a, b) => a.severity.localeCompare(b.severity),
			message: (a, b) => a.message.localeCompare(b.message),
			times: (a, b) => a.times - b.times,
			first: (a, b) => a.first - b.first,
			date: (a, b) => a.last - b.last,
		};
		const compare = Object.hasOwn(by, sort) ? by[sort] : by.date;
		const way = String(order).toLowerCase() == "asc" ? 1 : -1;
		found.sort((a, b) => way * compare(a, b));

		const rows = found.slice(offset, offset + limit).map((entry): LogGroup => ({
			id: entry.id,
			severity: entry.severity,
			message: entry.message,
			times: entry.times,
			date: new Date(entry.last),
			first: new Date(entry.first),
			latest: entry.latest.map(one => `${new Date(one.at).toISOString().replace("T", " ").slice(0, 19)}  ${one.message}`).join("\n"),
		}));
		return { total: found.length, totalNotFiltered, rows };
	};

	/**
	 * Different errors and warnings of the last 24 hours, and how many times the errors were written.
	 */
	const lastDay = (now: number): { errors: number; errorTimes: number; warnings: number } => {
		const since = Math.floor(now / HOUR_MS) - 23;
		let errors = 0, errorTimes = 0, warnings = 0;
		for (const entry of groups.values()) {
			let times = 0;
			for (const [hour, count] of entry.hours) if (hour >= since) times += count;
			if (times == 0) continue;
			if (isError(entry.severity)) { errors++; errorTimes += times; }
			else if (entry.severity == "WARN") warnings++;
		}
		return { errors, errorTimes, warnings };
	};

	return { add, list, lastDay };
};

export { createLogGroups, messageShape };
