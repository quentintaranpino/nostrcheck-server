/**
 * The rules of the moderation queue, apart from how it is drawn: which bucket a
 * file belongs to, what an action leaves on its row, what undoing it takes and
 * how the counters read. Mirrors mediaModerationWhere on the server.
 */

type ModStatus = 'pending' | 'checked' | 'safe' | 'nsfw' | 'active' | 'inactive' | 'banned' | 'all';
type ModFacet = 'active' | 'checked' | 'nsfw' | 'banned';
type ModSort = 'newest' | 'oldest' | 'largest';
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
	// The reports of the file nobody has handled yet.
	reports: ModReports | null;
	// What an AI model said of it, "" when none did.
	opinion: string;
}

interface ModReports { count: number; types: string[]; texts: string[]; since: number }

// The four conditions of a filter, all of them at once: "1" yes, "0" no, "" any.
type ModFacets = Record<ModFacet, string>;

interface ModFilters {
	facets: ModFacets;
	sort: ModSort;
	// "visual", "image/*", an exact type, or "" for every type.
	mimetype: string;
	category: string;
	// Only the files with reports to handle.
	reported: boolean;
	pubkey: string;
	// "YYYY-MM-DD" or "".
	since: string;
	until: string;
}

// What a row held before an action, by field: what undo writes back.
type ModPrevious = Partial<Record<ModField, number>>;

const on = (value: unknown): boolean => Number(value) == 1;

const FACETS: ModFacet[] = ['active', 'checked', 'nsfw', 'banned'];
const SORTS: ModSort[] = ['newest', 'oldest', 'largest'];

// What each named filter stands for. Mirrors mediaModerationStatusFacets (interfaces/admin.ts).
const PRESETS: Record<ModStatus, ModFacets> = {
	pending: { active: '1', checked: '0', nsfw: '', banned: '0' },
	checked: { active: '', checked: '1', nsfw: '', banned: '' },
	safe: { active: '', checked: '1', nsfw: '0', banned: '' },
	nsfw: { active: '', checked: '', nsfw: '1', banned: '' },
	active: { active: '1', checked: '', nsfw: '', banned: '' },
	inactive: { active: '0', checked: '', nsfw: '', banned: '' },
	banned: { active: '', checked: '', nsfw: '', banned: '1' },
	all: { active: '', checked: '', nsfw: '', banned: '' },
};

/**
 * The named filter a set of conditions spells.
 * @param facets - The conditions.
 * @returns Its name, or "" for a combination without one.
 */
const presetOf = (facets: ModFacets): ModStatus | '' => {
	return (Object.keys(PRESETS) as ModStatus[]).find(name => FACETS.every(key => PRESETS[name][key] == facets[key])) || '';
};

/**
 * The filters kept from the last visit. Reads what this page and the one before it stored.
 * @param stored - The stored JSON, or null.
 * @returns The filters to start with; anything it can't read falls back to the pending queue.
 */
const startFilters = (stored: string | null): ModFilters => {
	const filters: ModFilters = { facets: { ...PRESETS.pending }, sort: 'newest', mimetype: 'visual', category: '', reported: false, pubkey: '', since: '', until: '' };
	try {
		const kept = JSON.parse(stored || '{}') || {};
		if (typeof kept.status == 'string' && Object.keys(PRESETS).includes(kept.status)) filters.facets = { ...PRESETS[kept.status as ModStatus] };
		if (kept.facets && FACETS.every(key => ['', '0', '1'].includes(kept.facets[key]))) filters.facets = Object.fromEntries(FACETS.map(key => [key, kept.facets[key]])) as ModFacets;
		if (SORTS.includes(kept.sort)) filters.sort = kept.sort;
		if (typeof kept.mimetype == 'string') filters.mimetype = kept.mimetype;
		if (kept.reported === true) filters.reported = true;
	} catch { /* what was stored is not ours */ }
	return filters;
};

const toReports = (raw: unknown): ModReports | null => {
	const reports = raw as Partial<ModReports> | null | undefined;
	if (!reports || !(Number(reports.count) > 0)) return null;
	return { count: Number(reports.count), types: (reports.types || []).map(String), texts: (reports.texts || []).map(String), since: Number(reports.since) || 0 };
};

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
		reports: toReports(raw.reports),
		opinion: String(raw.opinion ?? ''),
	};
};

/** Where the admin reads a file from, also when it is hidden or banned. */
const fileUrl = (row: ModRow): string => `/api/v2/media/${encodeURIComponent(row.pubkey)}/${encodeURIComponent(row.filename)}`;

/** Where the admin plays a video from: a fragmented MP4 comes repackaged so every browser shows it, the rest redirects to fileUrl. */
const videoUrl = (row: ModRow): string => `/api/v2/admin/mediapreview/${encodeURIComponent(row.pubkey)}/${encodeURIComponent(row.filename)}`;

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
		if (['mp3', 'wav', 'ogg', 'm4a', 'weba', 'flac'].includes(ext)) return 'audio';
	}
	if (mimetype.startsWith('image/')) return 'image';
	if (mimetype.startsWith('video/')) return 'video';
	if (mimetype.startsWith('audio/')) return 'audio';
	return 'other';
};

/**
 * Why a file declared as video shows nothing: a voice note saved as a video has
 * no picture (the server read no size either), or the browser can't draw it.
 */
const noPicture = (row: ModRow): string => row.dimensions == '' || row.dimensions == '0x0' ? 'only sound, it has no picture' : 'this browser can only play its sound, not its picture';

/**
 * Whether a row meets every condition of the filter.
 * @param row - The file.
 * @param facets - The conditions.
 */
const matchesFacets = (row: ModRow, facets: ModFacets): boolean => {
	return FACETS.every(key => facets[key] == '' || on(row[key]) == (facets[key] == '1'));
};

/**
 * The conditions after changing one. A ban turns the file off, so asking for the banned ones
 * lets go of "active" and "not reviewed": with them nearly all of the banned would stay out.
 * @param facets - The conditions now.
 * @param key - The one that changes.
 * @param value - "1" yes, "0" no, "" any.
 */
const withFacet = (facets: ModFacets, key: ModFacet, value: string): ModFacets => {
	const next = { ...facets, [key]: value };
	return key == 'banned' && value == '1' ? { ...next, active: '', checked: '' } : next;
};

/** What the state of a file comes to, in a sentence: who can see it and where. */
const stateWords = (row: Pick<ModRow, 'banned' | 'active' | 'checked' | 'nsfw' | 'visibility'>): string => {
	if (row.banned == 1) return 'Banned. Nobody can open it.';
	if (row.active != 1) return 'Off. Its link answers not found.';
	if (row.checked != 1) return 'Waiting for review. It stays out of the public lists until then.';
	const link = 'It opens with its link and stays out of the public lists.';
	if (row.nsfw == 1) return `Reviewed as NSFW. ${link}`;
	if (row.visibility != 1) return `Reviewed, and hidden by its uploader. ${link}`;
	return 'Reviewed and public. It can show in the gallery.';
};

/** Whether a file has reports to handle. A ban answers them all, and the NSFW mark the ones about nudity. */
const hasReports = (row: ModRow): boolean =>
	row.reports != null && row.banned != 1 && !(row.nsfw == 1 && row.reports.types.every(type => type == 'nudity'));

/** Whether a row is still in what the filters show. */
const matchesFilters = (row: ModRow, filters: ModFilters): boolean =>
	matchesFacets(row, filters.facets) && (!filters.reported || hasReports(row));

/** Whether the file still waits for review, whatever the filter says. Nobody is served an inactive file, so it doesn't wait. */
const isPending = (row: ModRow): boolean => matchesFacets(row, PRESETS.pending);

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
 * The writes that undo a batch, grouped so many files take a few requests.
 * @param batch - What each file held before, by id.
 * @returns The writes in the order of undoSteps, each with the files it goes to.
 */
const undoBatches = (batch: Map<number, ModPrevious>): { field: ModField; value: number; ids: number[] }[] => {
	const out: { field: ModField; value: number; ids: number[] }[] = [];
	for (const [id, previous] of batch) {
		for (const [field, value] of undoSteps(previous)) {
			const group = out.find(item => item.field == field && item.value == value);
			if (group) group.ids.push(id); else out.push({ field, value, ids: [id] });
		}
	}
	const order = undoSteps({ nsfw: 0, banned: 0, active: 0, visibility: 0, checked: 0 }).map(step => step[0]);
	return out.sort((a, b) => order.indexOf(a.field) - order.indexOf(b.field));
};

/**
 * The server-wide pending count after a row changed.
 * @param pending - The count before, null when it was never read.
 * @param before - The row before the action.
 * @param after - The row after it.
 */
const trackPending = (pending: number | null, before: ModRow, after: ModRow): number | null => {
	if (pending == null || isPending(before) == isPending(after)) return pending;
	return Math.max(0, pending + (isPending(after) ? 1 : -1));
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
 * Whether what is typed in the search can be sent: a pubkey, a name, or a file by its hash, name or link.
 * Half a key is not a name.
 */
const isSearchable = (text: string): boolean => /[a-f0-9]{64}/i.test(text) || /^npub1[a-z0-9]{58}$/i.test(text) || !/^npub1|^[a-f0-9]{32,}$/i.test(text) && /^[^\s/\\@]{1,64}(@[^\s/\\@]+)?$/.test(text);

/**
 * The query string of /admin/mediamoderation for a filter.
 * @param filters - The filter.
 * @param extra - cursor and limit of a page, or count and facets of the metadata call.
 */
const queryOf = (filters: ModFilters, extra: Record<string, string>): string => {
	// The four conditions always travel: their presence tells the server it is not the old status= call.
	const params = new URLSearchParams({ ...filters.facets, ...extra });
	if (filters.sort != 'newest') params.set('sort', filters.sort);
	if (filters.mimetype != '') params.set('mimetype', filters.mimetype);
	if (filters.facets.banned == '1' && filters.category != '') params.set('category', filters.category);
	if (filters.reported) params.set('reported', '1');
	if (filters.pubkey != '') params.set('pubkey', filters.pubkey);
	if (filters.since != '') params.set('since', filters.since);
	if (filters.until != '') params.set('until', filters.until);
	return params.toString();
};

/**
 * The parts of the counter line, the filter on screen first.
 * @param preset - Named filter, "" for a combination of conditions.
 * @param pending - Pending files on the whole server, null when unknown.
 * @param total - Files in the filter, null when unknown.
 * @param loaded - Files on the grid still to work on.
 * @param done - Files processed in this session and still on the grid.
 */
const counterParts = (preset: ModStatus | 'reported' | '', pending: number | null, total: number | null, loaded: number, done: number): string[] => {
	const count = (value: number): string => value.toLocaleString('en');
	const parts: string[] = [];
	if (total != null) parts.push(preset == '' ? `${count(total)} in this filter` : `${count(total)} ${preset == 'all' ? (total == 1 ? 'file' : 'files') : preset == 'nsfw' ? 'NSFW' : preset}`);
	parts.push(`${count(loaded)} loaded`);
	if (done > 0) parts.push(`${count(done)} done here`);
	if (pending != null && !(preset == 'pending' && total == pending)) parts.push(`${count(pending)} pending on the server`);
	return parts;
};

export { FACETS, PRESETS, presetOf, startFilters, fileUrl, videoUrl, toRow, kindOf, noPicture, matchesFacets, matchesFilters, hasReports, withFacet, stateWords, isPending, isRetryable, applyField, previousOf, undoSteps, undoBatches, trackPending, spentLabel, monthRange, isSearchable, queryOf, counterParts };
export type { ModStatus, ModFacet, ModFacets, ModSort, ModField, ModKind, ModRow, ModFilters, ModPrevious, ModNotification };
