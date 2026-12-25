/**
 * The file manager's search: what is being filtered, how it is written in the
 * URL, the label of each filter, and what to suggest for the words typed.
 * No DOM here; behaviors/account-files.ts draws it.
 */

type ListKey = 'type' | 'tag' | 'shape' | 'is';
type EndKey = 'from' | 'to' | 'min' | 'max';
type FileFilter = { q: string } & Record<ListKey, string[]> & Record<EndKey, string>;
// A piece of a filter, as a suggestion or a chip adds or removes it.
type Patch = Partial<Record<ListKey | EndKey, string>>;
interface Suggestion { group: string; label: string; note?: string; patch: Patch }
interface Facets { tags: { tag: string; files: number }[]; formats: { format: string; files: number }[] }

const LISTS: ListKey[] = ['type', 'tag', 'shape', 'is'];
// A period or a size is one filter with two ends.
const RANGES: [EndKey, EndKey][] = [['from', 'to'], ['min', 'max']];
const MB = 1048576;
const TYPES: [string, string][] = [['image', 'Images'], ['video', 'Videos'], ['audio', 'Audio'], ['other', 'Other files']];
const SHAPES: [string, string][] = [['landscape', 'Landscape'], ['portrait', 'Portrait'], ['square', 'Square']];
const STATES: [string, string][] = [['hidden', 'Hidden'], ['public', 'Not hidden'], ['review', 'In review'], ['sensitive', 'Sensitive'], ['untagged', 'No tags']];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
// Other words for the same thing.
const ALSO: Record<string, string> = { photo: 'image', picture: 'image', movie: 'video', clip: 'video', music: 'audio', sound: 'audio', document: 'other', horizontal: 'landscape', vertical: 'portrait', private: 'hidden', pending: 'review', nsfw: 'sensitive' };

const emptyFilter = (): FileFilter => ({ q: '', type: [], tag: [], from: '', to: '', min: '', max: '', shape: [], is: [] });

const readFilter = (params: URLSearchParams): FileFilter => {
	const filter = emptyFilter();
	filter.q = params.get('q') || '';
	for (const key of LISTS) filter[key] = [...new Set((params.get(key) || '').split(',').map(v => v.trim()).filter(v => v != ''))];
	for (const key of ['from', 'to'] as const) if (/^\d{4}-\d{2}-\d{2}$/.test(params.get(key) || '')) filter[key] = params.get(key) || '';
	for (const key of ['min', 'max'] as const) if (/^\d{1,15}$/.test(params.get(key) || '')) filter[key] = params.get(key) || '';
	return filter;
};

const writeFilter = (filter: FileFilter, params: URLSearchParams): void => {
	if (filter.q.trim()) params.set('q', filter.q.trim());
	for (const key of LISTS) if (filter[key].length) params.set(key, filter[key].join(','));
	for (const key of RANGES.flat()) if (filter[key]) params.set(key, filter[key]);
};
const filterQuery = (filter: FileFilter): string => { const params = new URLSearchParams(); writeFilter(filter, params); return params.toString(); };
const isFiltered = (filter: FileFilter): boolean => filterQuery(filter) != '';

const inPatch = (patch: Patch, [start, end]: [EndKey, EndKey]): boolean => patch[start] !== undefined || patch[end] !== undefined;
const applyPatch = (filter: FileFilter, patch: Patch): void => {
	for (const key of LISTS) { const value = patch[key]; if (value && !filter[key].includes(value)) filter[key].push(value); }
	for (const range of RANGES) if (inPatch(patch, range)) for (const key of range) filter[key] = patch[key] || '';
};
const removePatch = (filter: FileFilter, patch: Patch): void => {
	for (const key of LISTS) if (patch[key]) filter[key] = filter[key].filter(v => v != patch[key]);
	for (const range of RANGES) if (inPatch(patch, range)) for (const key of range) filter[key] = '';
};
const hasPatch = (filter: FileFilter, patch: Patch): boolean =>
	LISTS.every(key => !patch[key] || filter[key].includes(patch[key]))
	&& RANGES.every(range => !inPatch(patch, range) || range.every(key => filter[key] == (patch[key] || '')));

// ── Labels ─────────────────────────────────────────────────────────
const isoDay = (date: Date): string => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const dayLabel = (iso: string): string => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); };
const sizeLabel = (bytes: string): string => { const mb = Number(bytes) / MB; return mb >= 1024 ? `${+(mb / 1024).toFixed(1)} GB` : mb >= 1 ? `${+mb.toFixed(1)} MB` : `${Math.round(Number(bytes) / 1024)} KB`; };
const periodLabel = (from: string, to: string): string => {
	if (!to) return `Since ${dayLabel(from)}`;
	if (!from) return `Until ${dayLabel(to)}`;
	if (from == to) return dayLabel(from);
	const [y, m, d] = from.split('-').map(Number);
	if (d == 1 && m == 1 && to == `${y}-12-31`) return String(y);
	if (d == 1 && to == isoDay(new Date(y, m, 0))) return `${MONTHS[m - 1]} ${y}`;
	return `${dayLabel(from)} to ${dayLabel(to)}`;
};
const rangeLabel = (min: string, max: string): string => min && max ? `${sizeLabel(min)} to ${sizeLabel(max)}` : min ? `Over ${sizeLabel(min)}` : `Under ${sizeLabel(max)}`;

/** The filters in force, except the words, each with how to take it away. */
const filterChips = (filter: FileFilter): { label: string; patch: Patch }[] => {
	const named = (key: ListKey, names: [string, string][]): { label: string; patch: Patch }[] =>
		filter[key].map(value => ({ label: names.find(n => n[0] == value)?.[1] || value.toUpperCase(), patch: { [key]: value } }));
	return [
		...filter.tag.map(tag => ({ label: `#${tag}`, patch: { tag } })),
		...named('type', TYPES), ...named('shape', SHAPES), ...named('is', STATES),
		...(filter.from || filter.to ? [{ label: periodLabel(filter.from, filter.to), patch: { from: '', to: '' } }] : []),
		...(filter.min || filter.max ? [{ label: rangeLabel(filter.min, filter.max), patch: { min: '', max: '' } }] : []),
	];
};

// ── Suggestions ────────────────────────────────────────────────────
const periods = (typed: string, now: Date): Suggestion[] => {
	const found: Suggestion[] = [];
	const add = (label: string, from: Date | null, to: Date | null): void => { found.push({ group: 'Uploaded', label, patch: { from: from ? isoDay(from) : '', to: to ? isoDay(to) : '' } }); };
	const ago = (days: number): Date => new Date(now.getFullYear(), now.getMonth(), now.getDate() - days);
	const starts = (name: string): boolean => typed.length > 1 && name.startsWith(typed);
	if (starts('today')) add('Today', ago(0), ago(0));
	if (starts('yesterday')) add('Yesterday', ago(1), ago(1));
	if (starts('last 7 days') || starts('week')) add('Last 7 days', ago(6), null);
	if (starts('last 30 days')) add('Last 30 days', ago(29), null);
	if (starts('this year')) add('This year', new Date(now.getFullYear(), 0, 1), null);
	const year = /^20\d\d$/.test(typed) ? Number(typed) : 0;
	if (year) add(typed, new Date(year, 0, 1), new Date(year, 11, 31));
	const month = /^([a-z]{3,9})(?:\s+(20\d\d))?$/.exec(typed);
	if (month) MONTHS.forEach((name, m) => {
		if (!name.toLowerCase().startsWith(month[1])) return;
		// Without a year, the last one that has started.
		const y = month[2] ? Number(month[2]) : now.getFullYear() - (m > now.getMonth() ? 1 : 0);
		add(`${name} ${y}`, new Date(y, m, 1), new Date(y, m + 1, 0));
	});
	const exact = /^(20\d\d)-(\d{1,2})-(\d{1,2})$/.exec(typed);
	const date = exact ? new Date(Number(exact[1]), Number(exact[2]) - 1, Number(exact[3])) : null;
	if (exact && date && date.getMonth() == Number(exact[2]) - 1) {
		const label = dayLabel(isoDay(date));
		add(label, date, date);
		add(`Since ${label}`, date, null);
		add(`Until ${label}`, null, date);
	}
	return found;
};

const sizes = (typed: string): Suggestion[] => {
	const match = /^(>|<|over |under )?\s*(\d{1,6}(?:[.,]\d)?)\s*(kb|mb|gb)$/.exec(typed);
	if (!match) return [];
	const unit = match[3] == 'kb' ? 1024 : match[3] == 'gb' ? MB * 1024 : MB;
	const bytes = String(Math.round(Number(match[2].replace(',', '.')) * unit));
	const over = { group: 'Size', label: rangeLabel(bytes, ''), patch: { min: bytes, max: '' } };
	const under = { group: 'Size', label: rangeLabel('', bytes), patch: { min: '', max: bytes } };
	const side = (match[1] || '').trim();
	return side == '<' || side == 'under' ? [under] : side ? [over] : [over, under];
};

// "tag:", "type:", "is:" and "shape:" keep to that kind of filter, "#" to tags.
const PREFIX = /^\s*(?:(tag|type|is|shape):|(#))\s*/i;
const hasPrefix = (input: string): boolean => PREFIX.test(input);

/** The filters the typed text could mean. */
const suggest = (input: string, facets: Facets, filter: FileFilter, now = new Date()): Suggestion[] => {
	const prefix = PREFIX.exec(input);
	const only = prefix ? prefix[2] ? 'tag' : prefix[1].toLowerCase() : '';
	const typed = input.slice(prefix ? prefix[0].length : 0).trim().toLowerCase();
	if (!typed && !only) return [];
	const singular = typed.length > 3 ? typed.replace(/s$/, '') : typed;
	const means = (key: string, label: string): boolean => [key, label.toLowerCase(), ...label.toLowerCase().split(' ')].some(word => word.startsWith(typed))
		|| typed.length > 2 && Object.entries(ALSO).some(([word, same]) => same == key && word.startsWith(singular));
	const pick = (key: ListKey, group: string, names: [string, string][]): Suggestion[] =>
		only && only != key ? [] : names.filter(([value, label]) => means(value, label)).map(([value, label]) => ({ group, label, patch: { [key]: value } }));

	const tags = only && only != 'tag' ? [] : facets.tags.filter(t => t.tag.includes(typed))
		.sort((a, b) => Number(b.tag.startsWith(typed)) - Number(a.tag.startsWith(typed)) || b.files - a.files).slice(0, 6)
		.map(t => ({ group: 'Tag', label: t.tag, note: t.files.toLocaleString('en'), patch: { tag: t.tag } }));
	const formats = only && only != 'type' ? [] : facets.formats.filter(f => f.format.startsWith(typed == 'jpg' ? 'jpeg' : typed)).slice(0, 4)
		.map(f => ({ group: 'Format', label: f.format.toUpperCase(), note: f.files.toLocaleString('en'), patch: { type: f.format } }));
	return [
		...tags, ...pick('type', 'Type', TYPES), ...formats,
		...(only ? [] : [...periods(typed, now), ...sizes(typed)]),
		...pick('shape', 'Shape', SHAPES), ...pick('is', 'Status', STATES),
	].filter(s => !hasPatch(filter, s.patch)).slice(0, 10);
};

export { TYPES, SHAPES, STATES, MB, emptyFilter, readFilter, writeFilter, isFiltered, filterQuery, applyPatch, removePatch, hasPatch, hasPrefix, filterChips, suggest, isoDay };
export type { FileFilter, Facets, Patch, Suggestion };
