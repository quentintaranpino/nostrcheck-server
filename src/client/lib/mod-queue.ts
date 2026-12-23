/**
 * The rules of the moderation queue, apart from how it is drawn: which bucket a
 * file belongs to, what an action leaves on its row, what undoing it takes and
 * how the counters read. Mirrors mediaModerationWhere on the server.
 */

type ModStatus = 'pending' | 'checked' | 'safe' | 'nsfw' | 'active' | 'inactive' | 'banned' | 'all';
type ModField = 'checked' | 'nsfw' | 'active' | 'visibility' | 'banned';
type ModKind = 'image' | 'video' | 'audio' | 'other';

interface ModNotification {
	id: number;
	status: string;
	attempts?: number;
	lasterror?: string;
}

interface ModRow {
	id: number;
	pubkey: string;
	filename: string;
	mimetype: string;
	original_hash: string;
	blurhash: string;
	dimensions: string;
	filesize: number;
	checked: number;
	active: number;
	visibility: number;
	nsfw: number;
	banned: number;
	bancategory: string;
	username: string;
	date: string;
	notification: ModNotification | null;
}

interface ModFilters {
	status: ModStatus;
	// "visual", "image/*", an exact type, or "" for every type.
	mimetype: string;
	category: string;
	pubkey: string;
	// "YYYY-MM-DD" or "".
	since: string;
	until: string;
}

// What a row held before an action, by field: what undo writes back.
type ModPrevious = Partial<Record<ModField, number>>;

interface ModPending {
	total: number;
	visual: number;
}

const on = (value: unknown): boolean => Number(value) == 1;

/**
 * Reads a row of /admin/mediamoderation into its typed form.
 * @param raw - The row as the server sent it.
 * @returns The row with numbers as numbers and missing texts as "".
 */
const toRow = (raw: Record<string, unknown>): ModRow => {
	const notification = raw.notification as Record<string, unknown> | null | undefined;
	return {
		id: Number(raw.id),
		pubkey: String(raw.pubkey ?? ''),
		filename: String(raw.filename ?? ''),
		mimetype: String(raw.mimetype ?? ''),
		original_hash: String(raw.original_hash ?? ''),
		blurhash: String(raw.blurhash ?? ''),
		dimensions: String(raw.dimensions ?? ''),
		filesize: Number(raw.filesize) || 0,
		checked: on(raw.checked) ? 1 : 0,
		active: on(raw.active) ? 1 : 0,
		visibility: on(raw.visibility) ? 1 : 0,
		nsfw: on(raw.nsfw) ? 1 : 0,
		banned: on(raw.banned) ? 1 : 0,
		bancategory: String(raw.bancategory ?? ''),
		username: String(raw.username ?? ''),
		date: String(raw.date ?? ''),
		notification: notification && notification.status
			? { id: Number(notification.id) || 0, status: String(notification.status), attempts: Number(notification.attempts) || 0, lasterror: String(notification.lasterror ?? '') }
			: null,
	};
};

/** Where the admin reads a file from, also when it is hidden or banned. */
const fileUrl = (row: ModRow): string => `/api/v2/media/${encodeURIComponent(row.pubkey)}/${encodeURIComponent(row.filename)}`;

/**
 * What a file can be shown as.
 * @param mimetype - Its declared type.
 * @param filename - Its name: old files were stored without a type, and the extension says it.
 */
const kindOf = (mimetype: string, filename: string = ''): ModKind => {
	if (mimetype == '') {
		const ext = filename.split('.').pop()?.toLowerCase() || '';
		if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif'].includes(ext)) return 'image';
		if (['mp4', 'mov', 'webm'].includes(ext)) return 'video';
		if (['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) return 'audio';
	}
	if (mimetype.startsWith('image/')) return 'image';
	if (mimetype.startsWith('video/')) return 'video';
	if (mimetype.startsWith('audio/')) return 'audio';
	return 'other';
};

/**
 * Whether a row belongs to a bucket. A banned file is no longer pending, and
 * "checked" still holds the NSFW ones.
 * @param row - The file.
 * @param status - The bucket of the filter.
 */
const matchesStatus = (row: ModRow, status: ModStatus): boolean => {
	if (status == 'pending') return !on(row.checked) && !on(row.banned);
	if (status == 'checked') return on(row.checked);
	if (status == 'safe') return on(row.checked) && !on(row.nsfw);
	if (status == 'nsfw') return on(row.nsfw);
	if (status == 'active') return on(row.active);
	if (status == 'inactive') return !on(row.active);
	if (status == 'banned') return on(row.banned);
	return true;
};

/** Whether the file still waits for review, whatever the filter says. */
const isPending = (row: ModRow): boolean => !on(row.checked) && !on(row.banned);

/** Whether there is something to look at. */
const isVisual = (row: ModRow): boolean => kindOf(row.mimetype) == 'image' || kindOf(row.mimetype) == 'video';

/** Whether its notification can be queued again: known, not sent, and with a record to requeue. */
const isRetryable = (row: ModRow): boolean => row.notification != null && row.notification.status != 'sent' && row.notification.id > 0;

/**
 * The row after an action. Marking NSFW also marks checked, as the server does.
 * @param row - The file before.
 * @param field - What was written.
 * @param value - 1 or 0.
 * @returns A new row; the given one is left alone.
 */
const applyField = (row: ModRow, field: ModField, value: number): ModRow => {
	if (field == 'nsfw') return { ...row, nsfw: value, checked: 1 };
	return { ...row, [field]: value };
};

/**
 * What undo has to write back after an action.
 * @param row - The file before the action.
 * @param field - What the action writes.
 */
const previousOf = (row: ModRow, field: ModField): ModPrevious => {
	if (field == 'nsfw') return { nsfw: row.nsfw, checked: row.checked };
	return { [field]: row[field] };
};

/**
 * The writes of an undo, in order. NSFW goes before checked: setting NSFW is
 * what marked the file checked, so checked is restored last.
 * @param previous - What the row held before.
 */
const undoSteps = (previous: ModPrevious): [ModField, number][] => {
	const order: ModField[] = ['nsfw', 'banned', 'active', 'visibility', 'checked'];
	return order.filter(field => previous[field] !== undefined).map(field => [field, on(previous[field]) ? 1 : 0]);
};

/**
 * The server-wide pending count after a row changed.
 * @param pending - The count before, null when it was never read.
 * @param before - The row before the action.
 * @param after - The row after it.
 */
const trackPending = (pending: ModPending | null, before: ModRow, after: ModRow): ModPending | null => {
	if (pending == null || isPending(before) == isPending(after)) return pending;
	const delta = isPending(after) ? 1 : -1;
	return { total: Math.max(0, pending.total + delta), visual: isVisual(after) ? Math.max(0, pending.visual + delta) : pending.visual };
};

/**
 * What was done to a file, for the tile that keeps its place after leaving the filter.
 * @param field - What was written.
 * @param value - 1 or 0.
 */
const spentLabel = (field: ModField, value: number): string => {
	if (field == 'checked') return value == 1 ? 'marked checked' : 'back to pending';
	if (field == 'nsfw') return value == 1 ? 'marked NSFW' : 'NSFW removed';
	if (field == 'active') return value == 1 ? 'activated' : 'deactivated';
	if (field == 'banned') return value == 1 ? 'banned' : 'ban lifted';
	return value == 1 ? 'made visible' : 'hidden';
};

/**
 * First and last day of a month box or of a range of two.
 * @param from - "YYYY-MM" or "".
 * @param to - "YYYY-MM" or "": empty means only the month of `from`.
 * @returns Both days, inclusive; "" when there is no filter.
 */
const monthRange = (from: string, to: string): { since: string; until: string } => {
	if (from != '' && to != '' && to < from) [from, to] = [to, from];
	const last = (month: string): string => {
		const [year, number] = month.split('-').map(Number);
		return `${month}-${String(new Date(year, number, 0).getDate()).padStart(2, '0')}`;
	};
	return { since: from != '' ? `${from}-01` : '', until: to != '' ? last(to) : from != '' ? last(from) : '' };
};

/**
 * The query string of /admin/mediamoderation for a filter.
 * @param filters - The filter.
 * @param extra - cursor and limit of a page, or count and facets of the metadata call.
 */
const queryOf = (filters: ModFilters, extra: Record<string, string>): string => {
	const params = new URLSearchParams({ status: filters.status, ...extra });
	if (filters.mimetype != '') params.set('mimetype', filters.mimetype);
	if (filters.status == 'banned' && filters.category != '') params.set('category', filters.category);
	if (filters.pubkey != '') params.set('pubkey', filters.pubkey);
	if (filters.since != '') params.set('since', filters.since);
	if (filters.until != '') params.set('until', filters.until);
	return params.toString();
};

/**
 * The parts of the counter line.
 * @param status - Bucket of the filter.
 * @param pending - Pending files on the whole server, null when unknown.
 * @param total - Files in the filter, null when unknown.
 * @param loaded - Files on the grid still to work on.
 * @param done - Files processed in this session and still on the grid.
 */
const counterParts = (status: ModStatus, pending: ModPending | null, total: number | null, loaded: number, done: number): string[] => {
	const count = (value: number): string => value.toLocaleString('en');
	const parts: string[] = [];
	if (pending != null) {
		parts.push(`${count(pending.total)} pending on the server`);
		if (pending.visual > 0 && pending.visual < pending.total) parts.push(`${count(pending.visual)} of them image or video`);
		if (total != null && total != pending.total) parts.push(`${count(total)} in this filter`);
	} else if (total != null) {
		parts.push(`${count(total)} ${status == 'all' ? 'files' : status}`);
	}
	parts.push(`${count(loaded)} loaded`);
	if (done > 0) parts.push(`${count(done)} done here`);
	return parts;
};

export { fileUrl, toRow, kindOf, matchesStatus, isPending, isVisual, isRetryable, applyField, previousOf, undoSteps, trackPending, spentLabel, monthRange, queryOf, counterParts };
export type { ModStatus, ModField, ModKind, ModRow, ModFilters, ModPrevious, ModPending, ModNotification };
