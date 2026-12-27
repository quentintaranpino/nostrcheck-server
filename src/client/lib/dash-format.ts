/**
 * The rules of the dashboard tables, free of the DOM so they can be tested:
 * how a query is asked for, how a stored value reads in a cell and how a
 * page of rows becomes a CSV file.
 */

type Row = Record<string, unknown>;

interface TableQuery {
	offset: number;
	limit: number;
	sort: string;
	order: 'asc' | 'desc';
	search: string;
	// field -> value, as /admin/moduledata takes them ("!1" is "not 1").
	filters: Record<string, string>;
}

const text = (value: unknown): string => value == null ? '' : String(value);

/**
 * What tells a row from the others of its page. A report that names several
 * files is a row per file, all with the id of the report; a connection has no
 * id, and its place changes as others come and go.
 * @param row - The row.
 * @param index - Its place, when there is nothing else to tell it by.
 */
const rowKey = (row: Row, index: number): string => {
	if (row.id == null) return row.ip == null ? `row-${index}` : `ip-${text(row.ip)}`;
	return row.blob_hash == null ? text(row.id) : `${text(row.id)}:${text(row.blob_hash)}`;
};

/**
 * Where the last page starts.
 * @param total - Rows in all.
 * @param limit - Rows per page.
 */
const lastOffset = (total: number, limit: number): number => Math.max(0, Math.ceil(total / limit) - 1) * limit;

/**
 * URL of a page of rows.
 * @param module - Name /admin/moduledata knows the table by.
 * @param query - Page, order, search and filters.
 * @returns The path with its query string.
 */
const moduleDataUrl = (module: string, query: TableQuery): string => {
	const params = new URLSearchParams();
	params.set('module', module);
	params.set('offset', String(query.offset));
	params.set('limit', String(query.limit));
	if (query.search != '') params.set('search', query.search);
	if (query.sort != '') {
		params.set('sort', query.sort);
		params.set('order', query.order);
	}
	const filters = Object.entries(query.filters).filter(([, value]) => value != '');
	if (filters.length > 0) params.set('filter', JSON.stringify(Object.fromEntries(filters)));
	return `/api/v2/admin/moduledata?${params}`;
};

/**
 * A long key with its middle taken out: "89e14be4…a4fdd02c".
 * @param value - The whole value.
 * @param head - Characters kept at the start.
 * @param tail - Characters kept at the end.
 * @returns The short form, or the value itself when it already fits.
 */
const shorten = (value: string, head: number = 8, tail: number = 8): string => {
	return value.length > head + tail + 1 ? `${value.slice(0, head)}…${value.slice(-tail)}` : value;
};

/**
 * The first characters of a long text.
 * @param value - The whole text.
 * @param max - Characters kept.
 * @returns The text cut with an ellipsis, or itself when it fits.
 */
const clip = (value: string, max: number = 60): string => {
	return value.length > max ? `${value.slice(0, max)}…` : value;
};

/**
 * A size in bytes as "812 B", "20.4 KB", "3.1 MB".
 * @param size - Bytes.
 * @returns The size in the largest unit that keeps it above one.
 */
const bytes = (size: number): string => {
	if (!Number.isFinite(size) || size < 0) return '';
	const units = ['B', 'KB', 'MB', 'GB', 'TB'];
	let value = size;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return `${unit == 0 ? value : value.toFixed(1)} ${units[unit]}`;
};

const pad = (n: number): string => String(n).padStart(2, '0');

/**
 * Unix seconds as local "2026-12-07 09:41".
 * @param value - Seconds since the epoch, as the events and bans store them.
 * @returns The date, or "" when the value is not a time.
 */
const unixToLocal = (value: unknown): string => {
	const seconds = Number(value);
	if (value == null || value === '' || !Number.isFinite(seconds) || seconds <= 0) return '';
	const d = new Date(seconds * 1000);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/**
 * A stored date as UTC "2026-12-07 09:41:03", without the T and the Z.
 * @param value - Anything Date can read.
 * @param millis - True keeps the milliseconds (logs).
 * @returns The date, or the value as text when it can't be read.
 */
const toUtc = (value: unknown, millis: boolean = false): string => {
	if (value == null || value === '') return '';
	const parsed = new Date(value as string | number);
	if (isNaN(parsed.getTime())) return text(value);
	return parsed.toISOString().slice(0, millis ? 23 : 19).replace('T', ' ');
};

/**
 * A 0/1 column in a word. 2 is "moderating": the classifier has the file.
 * @param value - The stored value.
 * @returns "yes", "no", "running" or "" when it is neither.
 */
const flagWord = (value: unknown): string => {
	const n = Number(value);
	if (value == null || value === '') return '';
	return n == 1 ? 'yes' : n == 0 ? 'no' : n == 2 ? 'running' : text(value);
};

// The audit log keeps the real column values; the reading of each lives here.
// checked = 0 is "unchecked" and nothing more: it means both "never moderated"
// and "the classifier did not return SAFE".
const AUDIT_WORDS: Record<string, Record<string, string>> = {
	checked: { '0': 'unchecked', '1': 'checked', '2': 'moderating' },
	nsfw: { '0': 'not nsfw', '1': 'nsfw' },
	active: { '0': 'inactive', '1': 'active' },
	visibility: { '0': 'hidden', '1': 'visible' },
};

// Which column each event's pair refers to. The rest store words or dates already.
const AUDIT_COLUMN: Record<string, string> = {
	classified: 'checked',
	checked_set: 'checked',
	checked_unset: 'checked',
	nsfw_set: 'nsfw',
	nsfw_unset: 'nsfw',
	activated: 'active',
	deactivated: 'active',
	visibility_changed: 'visibility',
};

// Events that have to reach somebody: the ones to see first in the log.
const AUDIT_INCIDENTS = ['csam_report', 'illegal_report', 'banned_hash_reupload', 'banned'];

/**
 * A value of the audit log as a person reads it.
 * @param eventtype - The event of the entry.
 * @param raw - The stored value.
 * @returns The word for it, or the value itself when there is none.
 */
const auditWord = (eventtype: unknown, raw: unknown): string => {
	const value = text(raw);
	if (value == '') return '';
	const words = AUDIT_WORDS[AUDIT_COLUMN[text(eventtype)] || ''];
	return words && words[value] != undefined ? words[value] : value;
};

const csvCell = (value: unknown): string => {
	const cell = text(value);
	// A leading = + - @ would run as a formula in a spreadsheet.
	const safe = /^[=+\-@]/.test(cell) ? `'${cell}` : cell;
	return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/**
 * The rows on screen as a CSV file, stored values and all columns.
 * @param fields - Column names, in order.
 * @param rows - The rows.
 * @returns The file's text.
 */
const rowsToCsv = (fields: string[], rows: Row[]): string => {
	const lines = [fields.map(csvCell).join(',')];
	for (const row of rows) lines.push(fields.map(field => csvCell(row[field])).join(','));
	return lines.join('\r\n');
};

/**
 * A title in the middle of a sentence: "Search users", but "Search IP addresses".
 * @param title - The title of the table.
 */
const inSentence = (title: string): string => /^[A-Z]{2}/.test(title) ? title : title[0].toLowerCase() + title.slice(1);

/**
 * The name of a stored field nobody gave a label to: "blob_active" is "Blob active".
 * @param field - Name in the database.
 */
const fieldLabel = (field: string): string => {
	const words = field.replace(/_/g, ' ').trim();
	return words == '' ? field : words[0].toUpperCase() + words.slice(1);
};

/**
 * The plural of a noun the tables use: "users", "ip addresses", "audit entries".
 * @param noun - The singular.
 * @returns The plural.
 */
const plural = (noun: string): string => {
	if (/[^aeiou]y$/.test(noun)) return `${noun.slice(0, -1)}ies`;
	return `${noun}${noun.endsWith('s') ? 'es' : 's'}`;
};

/**
 * "1 user", "3 users".
 * @param count - How many.
 * @param noun - The singular.
 * @returns The count with its noun.
 */
const countOf = (count: number, noun: string): string => {
	return `${count.toLocaleString('en')} ${count == 1 ? noun : plural(noun)}`;
};

// ISO 8601 week number of a date.
const isoWeek = (date: Date): number => {
	const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
	const day = d.getUTCDay() || 7;
	d.setUTCDate(d.getUTCDate() + 4 - day);
	const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
	return Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
};

type Bucket = 'day' | 'week' | 'month' | 'year';
type Point = { label: string; count: number };

const BUCKETS: Bucket[] = ['day', 'week', 'month', 'year'];
// How many of each a chart shows. The server doesn't count further back (dbCountBucketModuleData).
const BUCKET_SIZES: Record<Exclude<Bucket, 'year'>, number> = { day: 30, week: 26, month: 24 };

/** "today", "last week"... for the current one (0) and the one before (1). */
const bucketName = (bucket: Bucket, ago: 0 | 1): string =>
	bucket == 'day' ? ['today', 'yesterday'][ago] : `${['this', 'last'][ago]} ${bucket}`;

const two = (n: number): string => String(n).padStart(2, '0');

// The year an ISO week belongs to is the one of its Thursday.
const weekKey = (monday: Date): string => `${new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 3).getFullYear()}-${two(isoWeek(monday))}`;

/**
 * Lays the counts the server grouped on a fixed run of days, weeks, months or
 * years ending now, so one with nothing in it still has its place.
 * @param bucket - What each count is of.
 * @param data - Rows of /admin/modulecountdata?action=bucketCount: { bucket: "2026-12", count }.
 * @param now - Today.
 * @param size - How many, the last one being the current.
 * @returns One { label, count } per bucket, oldest first.
 */
const bucketSeries = (bucket: Bucket, data: { bucket?: unknown; count?: unknown }[], now: Date = new Date(), size?: number): Point[] => {
	const counts = new Map(data.map(row => [text(row.bucket), Number(row.count) || 0]));
	const years = [...counts.keys()].map(Number).filter(year => year > 2000 && year <= now.getFullYear());
	const length = size || (bucket == 'year' ? Math.min(20, Math.max(5, now.getFullYear() - Math.min(now.getFullYear(), ...years) + 1)) : BUCKET_SIZES[bucket]);
	const [year, month, date] = [now.getFullYear(), now.getMonth(), now.getDate()];
	const short = (d: Date): string => `${d.toLocaleString('en', { month: 'short' })} ${d.getDate()}`;

	return Array.from({ length }, (_, index) => {
		const ago = length - 1 - index;
		let key = '';
		let label = '';
		if (bucket == 'day') {
			const d = new Date(year, month, date - ago);
			key = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
			label = short(d);
		} else if (bucket == 'week') {
			const monday = new Date(year, month, date - ((now.getDay() + 6) % 7) - ago * 7);
			key = weekKey(monday);
			label = short(monday);
		} else if (bucket == 'month') {
			const d = new Date(year, month - ago, 1);
			key = `${d.getFullYear()}-${two(d.getMonth() + 1)}`;
			label = `${d.toLocaleString('en', { month: 'short' })} ${String(d.getFullYear()).slice(2)}`;
		} else {
			key = label = String(year - ago);
		}
		return { label, count: counts.get(key) || 0 };
	});
};

export { text, rowKey, lastOffset, inSentence, fieldLabel, moduleDataUrl, shorten, clip, bytes, unixToLocal, toUtc, flagWord, auditWord, rowsToCsv, plural, countOf, bucketSeries, bucketName, BUCKETS, AUDIT_INCIDENTS };
export type { Bucket, Point, Row, TableQuery };
