import { useEffect, useRef, useState } from 'preact/hooks';
import { getJson, postJson } from '../../lib/dash-api.js';
import { countOf } from '../../lib/dash-format.js';
import { moveNavCount, setNavCount } from '../../lib/nav-badge.js';
import { hasReports, isSearchable, withFacet, applyField, counterParts, isPending, isRetryable, matchesFilters, monthRange, presetOf, PRESETS, previousOf, queryOf, spentLabel, startFilters, toRow, trackPending, undoBatches } from '../../lib/mod-queue.js';
import type { ModFacet, ModField, ModFilters, ModPrevious, ModRow, ModSort, ModStatus } from '../../lib/mod-queue.js';
import { ActionBar } from '../dashboard/ActionBar.js';
import { PeopleInput } from '../dashboard/PeopleInput.js';
import { AskDialog } from '../dashboard/AskDialog.js';
import type { Category } from '../dashboard/AskDialog.js';
import type { Ask, Given } from '../dashboard/actions.js';
import { Tile } from './Tile.js';
import type { TileAct } from './Tile.js';
import { Viewer } from './Viewer.js';
import { createColumns } from '../../lib/columns.js';
import { createPicking } from '../../lib/pick.js';
import { createVideos } from './videos.js';
import { createWhere } from '../../lib/gallery/where.js';

type QueueProps = { categories: Category[] };

type Facets = { mimetypes?: { mimetype?: unknown; count?: unknown }[]; pubkeys?: { pubkey?: unknown; username?: unknown; count?: unknown }[]; pending?: { total?: unknown } };
type PageAnswer = { status?: string; message?: string; total?: unknown; rows?: Record<string, unknown>[]; facets?: Facets };
// `batch`: what several files held before the last action, to take it back whole.
type Notice = { ok: boolean; message: string; batch?: Map<number, ModPrevious> };
type Written = { processed: number; failed: Set<number>; error: string; released: number[]; held: number[]; copies: number[] };
type Question = { ask: Ask; run: (given: Given) => Promise<string> };

const API = '/api/v2/admin';
const PAGE = 60;
// Ids per request of a bulk action.
const BATCH = 200;
const TABLE = 'filesData';

const STATUSES: [ModStatus, string][] = [['pending', 'Pending review'], ['checked', 'Checked (NSFW included)'], ['safe', 'Safe (checked, not NSFW)'], ['nsfw', 'NSFW (hidden from listings)'], ['active', 'Active'], ['inactive', 'Inactive'], ['banned', 'Banned'], ['all', 'All files']];
const LENSES: [string, string][] = [['visual', 'Image & video'], ['image/*', 'Images'], ['video/*', 'Videos'], ['audio/*', 'Audio'], ['', 'All types']];
const CONDITIONS: { key: ModFacet; label: string; yes: string; no: string }[] = [
	{ key: 'active', label: 'Active', yes: 'Active', no: 'Inactive' },
	{ key: 'checked', label: 'Reviewed', yes: 'Reviewed', no: 'Not reviewed' },
	{ key: 'nsfw', label: 'NSFW', yes: 'NSFW', no: 'Not NSFW' },
	{ key: 'banned', label: 'Banned', yes: 'Banned', no: 'Not banned' },
];
const ORDERS: [ModSort, string][] = [['newest', 'Newest'], ['oldest', 'Oldest'], ['largest', 'Largest']];
const SPEEDS = ['1', '1.5', '2', '3', '5'];

// The same keys as the page this replaces, so its preferences carry over.
// filters: a new name since the reports and the files of a key stopped being kept as the usual view.
const STORE = { filters: 'moderationFilters', autoplay: 'moderationGalleryAutoplay', blur: 'moderationGallerySafetyBlur', speed: 'moderationGalleryVideoSpeed', columns: 'moderationGalleryColumns', advance: 'moderationGalleryAdvance' };

const stored = (key: string): string | null => { try { return localStorage.getItem(key); } catch { return null; } };
const store = (key: string, value: string): void => { try { localStorage.setItem(key, value); } catch { /* storage blocked */ } };

const firstFilters = (): ModFilters => {
	const filters = startFilters(stored(STORE.filters));
	// A link from the overview opens the queue on one key, or on what people reported.
	try {
		const params = new URLSearchParams(location.search);
		if (params.get('reported') == '1') return { ...filters, facets: { ...PRESETS.all }, mimetype: '', category: '', reported: true };
		const pubkey = params.get('pubkey') || '';
		if (/^[a-f0-9]{64}$/i.test(pubkey)) { filters.pubkey = pubkey.toLowerCase(); filters.facets = { ...PRESETS.all }; filters.mimetype = ''; filters.reported = false; }
	} catch { /* no location */ }
	return filters;
};

/**
 * The moderation queue: a grid of the hosted files, each with its own actions,
 * a bar for the selection and a viewer driven from the keyboard. A processed
 * file stays where it was, greyed and with an undo, until "Clear processed":
 * nothing moves under the pointer.
 */
const Queue = ({ categories }: QueueProps) => {

	// What the grid holds. Kept out of state: an action touches a few of hundreds of rows.
	const data = useRef({
		rows: new Map<number, ModRow>(),
		picked: new Set<number>(),
		spent: new Map<number, { label: string; previous: ModPrevious }>(),
		busy: new Set<number>(),
		// The last file of the last page: its id, and its size when they come by size.
		cursor: 0,
		cursorSize: 0,
		exhausted: false,
		loading: false,
		// Every reset starts a new run: an answer of an older one is dropped.
		run: 0,
		needFacets: true,
		picking: createPicking<number>(),
	}).current;
	const [, redraw] = useState(0);
	const draw = (): void => redraw(n => n + 1);

	const [filters, setFilters] = useState<ModFilters>(firstFilters);
	const [months, setMonths] = useState({ from: '', to: '' });
	const [pubkeyText, setPubkeyText] = useState(filters.pubkey);
	const [total, setTotal] = useState<number | null>(null);
	const [pending, setPending] = useState<number | null>(null);
	useEffect(() => { if (pending != null) setNavCount('moderation', pending); }, [pending]);
	// A file whose reports were just handled, or are open again.
	const trackReports = (before: ModRow, after: ModRow): void => moveNavCount('reports', Number(hasReports(after)) - Number(hasReports(before)));
	const [facets, setFacets] = useState<Facets>({});
	const [failure, setFailure] = useState('');
	const [pubkeyError, setPubkeyError] = useState('');
	const [notice, setNotice] = useState<Notice | null>(null);
	const [question, setQuestion] = useState<Question | null>(null);
	const [asking, setAsking] = useState(false);
	const [askError, setAskError] = useState('');
	const [more, setMore] = useState(false);
	const [view, setView] = useState<{ ids: number[]; index: number } | null>(null);
	const [autoplay, setAutoplay] = useState(() => stored(STORE.autoplay) != '0');
	const [blur, setBlur] = useState(() => stored(STORE.blur) == '1');
	const [speed, setSpeed] = useState(() => SPEEDS.includes(stored(STORE.speed) || '') ? String(stored(STORE.speed)) : '2');

	const [advance, setAdvance] = useState(() => stored(STORE.advance) == '1');

	const videos = useRef(createVideos(autoplay, Number(speed))).current;
	const grid = useRef<HTMLUListElement>(null);
	const columns = useRef(createColumns(STORE.columns, () => grid.current, () => grid.current)).current;
	const [shownColumns, setShownColumns] = useState(0);
	const stepColumns = (delta: number): void => { setShownColumns(columns.step(delta)); requestAnimationFrame(videos.reconcile); };
	useEffect(() => { columns.apply(); setShownColumns(columns.now()); }, []);
	const sentinel = useRef<HTMLDivElement>(null);
	const root = useRef<HTMLDivElement>(null);
	const pubkeyTimer = useRef(0);
	const beforeSearch = useRef<ModFilters | null>(null);
	const live = useRef({ filters });
	live.current = { filters };

	const order = (): number[] => [...data.rows.keys()].filter(id => !data.spent.has(id));

	// ------------------------------------------------------------------ loading

	const loadMeta = async (run: number): Promise<void> => {
		const wantFacets = data.needFacets;
		try {
			const answer = await getJson<PageAnswer>(`${API}/mediamoderation?${queryOf(live.current.filters, { limit: '0', count: '1', ...(wantFacets ? { facets: '1' } : {}) })}`);
			if (run != data.run || answer.status != 'success') return;
			if (Number(answer.total) >= 0) setTotal(Number(answer.total));
			if (wantFacets && answer.facets) {
				setFacets(answer.facets);
				if (answer.facets.pending) setPending(Number(answer.facets.pending.total) || 0);
				data.needFacets = false;
			}
		} catch { /* the counters stay as they were: the grid does not depend on them */ }
	};

	const loadPage = async (): Promise<number[]> => {
		if (data.loading || data.exhausted) return [];
		const run = data.run;
		data.loading = true;
		draw();
		if (data.cursor == 0 && data.rows.size == 0) loadMeta(run);
		const added: number[] = [];
		try {
			const answer = await getJson<PageAnswer>(`${API}/mediamoderation?${queryOf(live.current.filters, { limit: String(PAGE), ...(data.cursor > 0 ? { cursor: String(data.cursor), ...(live.current.filters.sort == 'largest' ? { cursorsize: String(data.cursorSize) } : {}) } : {}) })}`);
			if (run != data.run) return [];
			if (answer.status != 'success') throw new Error(answer.message || 'unexpected answer from the server');
			const rows = Array.isArray(answer.rows) ? answer.rows.map(toRow) : [];
			for (const row of rows) {
				data.cursor = row.id;
				data.cursorSize = row.filesize;
				if (data.rows.has(row.id)) continue;
				data.rows.set(row.id, row);
				added.push(row.id);
			}
			if (rows.length < PAGE) data.exhausted = true;
			setFailure('');
		} catch (e) {
			if (run != data.run) return [];
			setFailure(`The files could not be read. ${e instanceof Error ? e.message : 'No answer from the server'}`);
		}
		data.loading = false;
		draw();
		return added;
	};

	const reset = (facetsToo: boolean): void => {
		data.run++;
		data.rows.clear();
		data.picked.clear();
		data.spent.clear();
		data.busy.clear();
		data.cursor = 0;
		data.cursorSize = 0;
		data.exhausted = false;
		data.loading = false;
		data.picking.forget();
		if (facetsToo) data.needFacets = true;
		videos.stopAll();
		setTotal(null);
		setFailure('');
		setNotice(null);
		loadPage();
	};

	// A new filter is a new grid. The conditions also change what the facets count.
	const lastFacets = useRef(filters.facets);
	useEffect(() => {
		reset(lastFacets.current != filters.facets);
		lastFacets.current = filters.facets;
		// The reports and the files of one key are a visit, not how the queue is left for the next time.
		if (!filters.reported && filters.pubkey == '') store(STORE.filters, JSON.stringify({ facets: filters.facets, mimetype: filters.mimetype, sort: filters.sort }));
	}, [filters]);

	useEffect(() => {
		const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) loadPage(); }, { rootMargin: '400px' });
		if (sentinel.current) observer.observe(sentinel.current);
		// The date of the row in the middle of the screen: how far back the review got, and the way up.
		const where = root.current && grid.current ? createWhere(root.current, grid.current) : (): void => undefined;
		let scheduled = false;
		const onScroll = (): void => {
			if (scheduled) return;
			scheduled = true;
			requestAnimationFrame(() => {
				scheduled = false;
				videos.reconcile();
				const box = grid.current?.getBoundingClientRect();
				if (!box) return;
				let date = '';
				for (const [fx, fy] of [[0.5, 0.5], [0.3, 0.45], [0.7, 0.55]]) {
					const tile = document.elementFromPoint(box.left + box.width * fx, window.innerHeight * fy)?.closest('.nc-mod-tile') as HTMLElement | null;
					date = tile ? (data.rows.get(Number(tile.dataset.id))?.date || '') : '';
					if (date != '') break;
				}
				where(date == '' ? 0 : Date.parse(`${date.slice(0, 10)}T12:00:00`) / 1000, window.scrollY / window.innerHeight);
			});
		};
		window.addEventListener('scroll', onScroll, { passive: true });
		return () => { observer.disconnect(); window.removeEventListener('scroll', onScroll); videos.destroy(); };
	}, []);

	// ------------------------------------------------------------------ actions

	const setBusy = (ids: number[], busy: boolean): void => {
		for (const id of ids) { if (busy) data.busy.add(id); else data.busy.delete(id); }
		draw();
	};

	const postBulk = async (table: string, ids: number[], field: string, value: string, reason: string = '', category: string = ''): Promise<Written> => {
		const failed = new Set<number>();
		const released: number[] = [];
		const held: number[] = [];
		const copies: number[] = [];
		let processed = 0;
		let error = '';
		for (let i = 0; i < ids.length; i += BATCH) {
			const chunk = ids.slice(i, i + BATCH);
			const answer = await postJson(`${API}/bulkmoderate`, { table, ids: chunk, field, value, reason, category });
			if (!answer.ok) {
				error = answer.message;
				chunk.forEach(id => failed.add(id));
				continue;
			}
			processed += Number(answer.data.processed) || 0;
			for (const id of (answer.data.failed as unknown[] || [])) failed.add(Number(id));
			released.push(...(answer.data.released as unknown[] || []).map(Number));
			held.push(...(answer.data.held as unknown[] || []).map(Number));
			copies.push(...(answer.data.copies as unknown[] || []).map(Number));
		}
		return { processed, failed, error, released, held, copies };
	};

	// What a write leaves on the grid: the row, the counters, and the tile greyed when it left the filter.
	const settle = (id: number, field: ModField, value: number, previous: ModPrevious, label: string = spentLabel(field, value)): void => {
		const before = data.rows.get(id);
		if (!before) return;
		const after = applyField(before, field, value);
		data.rows.set(id, after);
		setPending(now => trackPending(now, before, after)); trackReports(before, after);
		const spent = data.spent.get(id);
		if (spent) {
			// Changed again from the viewer: undo still goes back to how it was found.
			data.spent.set(id, { label, previous: { ...previous, ...spent.previous } });
		} else if (!matchesFilters(after, live.current.filters)) {
			data.spent.set(id, { label, previous });
			data.picked.delete(id);
			setTotal(now => now != null && now > 0 ? now - 1 : now);
		}
	};

	// Files of the same uploader that went along on the server: approving the flagged
	// ones releases the uploads held by them, taking that back holds them again.
	const follow = ({ released, held, copies }: Written, field: ModField, value: number): string => {
		// The same file uploaded by other people, hidden or shown with this one.
		for (const id of copies) {
			const row = data.rows.get(id);
			if (!row) continue;
			const after = applyField(row, field, value);
			if (!data.spent.has(id) || !matchesFilters(after, live.current.filters)) { settle(id, field, value, previousOf(row, field)); continue; }
			data.rows.set(id, after);
			setPending(now => trackPending(now, row, after)); trackReports(row, after);
			data.spent.delete(id);
			setTotal(now => now != null ? now + 1 : now);
		}
		for (const id of released) {
			const row = data.rows.get(id);
			if (row && !data.spent.has(id)) settle(id, 'checked', 1, { checked: row.checked }, 'approved with the flagged one');
		}
		for (const id of held) {
			const row = data.rows.get(id);
			if (!row) continue;
			data.rows.set(id, { ...row, checked: 0 });
			if (!data.spent.has(id) || !matchesFilters({ ...row, checked: 0 }, live.current.filters)) continue;
			data.spent.delete(id);
			setTotal(now => now != null ? now + 1 : now);
		}
		if (released.length + held.length + copies.length == 0) return '';
		// Most of them are not on the grid: the counters are read again.
		data.needFacets = true;
		loadMeta(data.run);
		return [
			released.length > 0 ? `${countOf(released.length, 'held file')} of the same uploader approved too` : '',
			copies.length > 0 ? `${countOf(copies.length, 'copy')} from other people too` : '',
			held.length > 0 ? `${countOf(held.length, 'file')} of the same uploader back to pending` : '',
		].filter(text => text != '').join('. ');
	};

	const act = async (ids: number[], field: ModField, value: number, reason: string = '', category: string = ''): Promise<string> => {
		ids = ids.filter(id => data.rows.has(id));
		if (ids.length == 0) return '';
		const before = new Map(ids.map(id => [id, previousOf(data.rows.get(id) as ModRow, field)]));
		setBusy(ids, true);
		const written = await postBulk(TABLE, ids, field, String(value), reason, category);
		const { processed, failed, error } = written;
		for (const id of ids) {
			if (failed.has(id)) continue;
			settle(id, field, value, before.get(id) || {});
			if (field == 'banned' && value == 1) data.rows.set(id, { ...(data.rows.get(id) as ModRow), bancategory: category });
		}
		const along = follow(written, field, value);
		setBusy(ids, false);
		videos.reconcile();
		const problem = failed.size > 0 ? `${countOf(failed.size, 'file')} could not be updated${error != '' ? `: ${error}` : ''}` : '';
		setNotice(problem != '' ? { ok: false, message: problem } : {
			ok: true,
			message: `${countOf(processed, 'file')}: ${spentLabel(field, value)}${along != '' ? `. ${along}` : ''}`,
			batch: ids.length > 1 ? before : undefined,
		});
		return problem;
	};

	// Looked at, and the files stay: their reports are answered.
	const dismiss = async (ids: number[]): Promise<void> => {
		ids = ids.filter(id => data.rows.get(id)?.reports);
		if (ids.length == 0) { setNotice({ ok: false, message: 'Nothing to dismiss: no reports here' }); return; }
		setBusy(ids, true);
		const answer = await postJson(`${API}/reports/dismiss`, { ids });
		setBusy(ids, false);
		if (!answer.ok) { setNotice({ ok: false, message: answer.message || 'The reports could not be dismissed' }); return; }
		const left = Number((answer.data as { left?: unknown }).left) || 0;
		// One that names more files stays open, and so does its mark until they are looked at.
		if (left == 0) for (const id of ids) {
			const before = data.rows.get(id) as ModRow;
			const after: ModRow = { ...before, reports: null };
			trackReports(before, after);
			data.rows.set(id, after);
			if (live.current.filters.reported) { data.rows.delete(id); data.picked.delete(id); setTotal(now => now != null ? Math.max(0, now - 1) : now); }
		}
		draw();
		setNotice({ ok: true, message: left == 0 ? `Reports of ${countOf(ids.length, 'file')} dismissed` : `${countOf(left, 'report')} left open: ${left == 1 ? 'it names' : 'they name'} more files` });
	};

	const undo = async (batch: Map<number, ModPrevious>): Promise<void> => {
		const ids = [...batch.keys()].filter(id => data.rows.has(id));
		if (ids.length == 0) return;
		setBusy(ids, true);
		setNotice(null);
		const refused = new Set<number>();
		const told: string[] = [];
		let problem = '';
		for (const { field, value, ids: all } of undoBatches(batch)) {
			const targets = all.filter(id => data.rows.has(id) && !refused.has(id));
			if (targets.length == 0) continue;
			const written = await postBulk(TABLE, targets, field, String(value));
			for (const id of targets) {
				if (written.failed.has(id)) { refused.add(id); continue; }
				const before = data.rows.get(id) as ModRow;
				const after: ModRow = { ...before, [field]: value, ...(field == 'banned' && value == 0 ? { bancategory: '' } : {}) };
				data.rows.set(id, after);
				setPending(now => trackPending(now, before, after)); trackReports(before, after);
			}
			if (written.error != '') problem = written.error;
			const along = follow(written, field, value);
			if (along != '') told.push(along);
		}
		for (const id of ids) {
			if (refused.has(id) || !data.spent.delete(id)) continue;
			if (matchesFilters(data.rows.get(id) as ModRow, live.current.filters)) setTotal(now => now != null ? now + 1 : now);
		}
		setBusy(ids, false);
		videos.reconcile();
		setNotice(refused.size > 0
			? { ok: false, message: `${countOf(refused.size, 'file')} could not be put back: ${problem || 'the server refused'}` }
			: { ok: true, message: [`${countOf(ids.length, 'file')} put back as before`, ...told].join('. ') });
	};
	const undoOne = (id: number): void => {
		const spent = data.spent.get(id);
		if (spent) undo(new Map([[id, spent.previous]]));
	};

	const remove = async (ids: number[]): Promise<string> => {
		setBusy(ids, true);
		let deleted = 0;
		let error = '';
		for (const id of ids) {
			const answer = await postJson(`${API}/deleterecord`, { table: TABLE, id });
			if (!answer.ok) { error = answer.message; continue; }
			deleted++;
			const row = data.rows.get(id);
			if (row && isPending(row)) setPending(now => trackPending(now, row, { ...row, checked: 1 }));
			if (!data.spent.has(id)) setTotal(now => now != null && now > 0 ? now - 1 : now);
			data.rows.delete(id);
			data.picked.delete(id);
			data.spent.delete(id);
		}
		setBusy(ids, false);
		const problem = deleted < ids.length ? `${countOf(ids.length - deleted, 'file')} could not be deleted${error != '' ? `: ${error}` : ''}` : '';
		setNotice(problem != '' ? { ok: false, message: problem } : { ok: true, message: `${countOf(deleted, 'file')} deleted for good` });
		return problem;
	};

	const retry = async (ids: number[]): Promise<void> => {
		const targets = ids.map(id => data.rows.get(id)).filter((row): row is ModRow => row != null && isRetryable(row));
		if (targets.length == 0) { setNotice({ ok: false, message: 'Nothing to retry: no pending or failed notification here' }); return; }
		setBusy(targets.map(row => row.id), true);
		const { processed, failed, error } = await postBulk('auditlogData', targets.map(row => Number(row.notification?.id)), 'status', 'pending');
		for (const row of targets) {
			if (row.notification && !failed.has(row.notification.id)) data.rows.set(row.id, { ...row, notification: { ...row.notification, status: 'pending' } });
		}
		setBusy(targets.map(row => row.id), false);
		setNotice(failed.size > 0 ? { ok: false, message: `${countOf(failed.size, 'notification')} could not be queued${error != '' ? `: ${error}` : ''}` } : { ok: true, message: `${countOf(processed, 'notification')} back in the queue` });
	};

	const recategorize = async (ids: number[], category: string, reason: string): Promise<string> => {
		setBusy(ids, true);
		const answer = await postJson(`${API}/recategorizeban`, { ids, category, reason });
		if (answer.ok) {
			const failed = new Set((answer.data.failed as unknown[] || []).map(Number));
			for (const id of ids) {
				const row = data.rows.get(id);
				if (row && !failed.has(id)) data.rows.set(id, { ...row, bancategory: category });
			}
		}
		setBusy(ids, false);
		setNotice({ ok: answer.ok, message: answer.message || (answer.ok ? `${countOf(ids.length, 'file')} recategorised` : 'The category could not be changed') });
		return answer.ok ? '' : (answer.message || 'The category could not be changed');
	};

	// ---------------------------------------------------------------- questions

	const files = (ids: number[]): string => countOf(ids.length, 'file');
	const reason = { label: 'Reason', placeholder: 'What the record will say', value: '', required: false };

	const askBan = (ids: number[]): void => {
		if (ids.length == 0) return;
		setQuestion({
			ask: { title: `Ban ${files(ids)}`, body: 'A banned file stops being served and stays as evidence.', note: 'CSAM and SERVICE_ABUSE also ban the uploader.', confirm: 'Ban', danger: true, categories: true, input: reason },
			run: given => act(ids, 'banned', 1, given.input.trim(), given.category),
		});
	};
	const askRecategorize = (ids: number[]): void => {
		ids = ids.filter(id => data.rows.get(id)?.banned == 1);
		if (ids.length == 0) return;
		setQuestion({
			ask: { title: `Change the category of ${files(ids)}`, body: 'Leaving CSAM or SERVICE_ABUSE lifts the uploader bans; entering them bans the uploader.', confirm: 'Change category', categories: true, input: reason },
			run: given => recategorize(ids, given.category, given.input.trim()),
		});
	};
	const askDelete = (ids: number[]): void => {
		if (ids.length == 0) return;
		setQuestion({ ask: { title: `Delete ${files(ids)}`, body: 'The files and their records are removed for good.', note: 'This cannot be undone. A ban keeps the evidence; this does not.', confirm: 'Delete for good', danger: true }, run: () => remove(ids) });
	};
	const askActive = (ids: number[], value: number): void => {
		if (ids.length == 0) return;
		setQuestion({ ask: { title: `${value == 1 ? 'Activate' : 'Deactivate'} ${files(ids)}`, body: value == 1 ? 'They are served again.' : 'They answer not found until activated again.', confirm: value == 1 ? 'Activate' : 'Deactivate' }, run: () => act(ids, 'active', value) });
	};

	const answer = async (given: Given): Promise<void> => {
		if (!question) return;
		setAsking(true);
		setAskError('');
		const problem = await question.run(given);
		setAsking(false);
		if (problem != '') { setAskError(problem); return; }
		setQuestion(null);
	};

	// ---------------------------------------------------------------- the grid

	const openViewer = (id: number): void => {
		videos.stopAll();
		const ids = order();
		setNotice(null);
		setView({ ids, index: Math.max(ids.indexOf(id), 0) });
	};

	const onTile = (id: number, what: TileAct, event: MouseEvent): void => {
		const row = data.rows.get(id);
		if (!row) return;
		if (what == 'pick') {
			const range = event.shiftKey ? data.picking.range(order(), id) : null;
			if (range) for (const other of range) data.picked.add(other);
			else {
				const on = !data.picked.has(id);
				if (on) data.picked.add(id); else data.picked.delete(id);
				data.picking.note(id, on);
			}
			draw();
		}
		else if (what == 'checked') act([id], 'checked', row.checked == 1 ? 0 : 1);
		else if (what == 'nsfw') act([id], 'nsfw', row.nsfw == 1 ? 0 : 1);
		else if (what == 'active') act([id], 'active', row.active == 1 ? 0 : 1);
		else if (what == 'ban') askBan([id]);
		else if (what == 'delete') askDelete([id]);
		else if (what == 'retry') retry([id]);
		else if (what == 'dismiss') dismiss([id]);
		else if (what == 'undo') undoOne(id);
		else if (what == 'open') openViewer(id);
	};
	const tileHandler = useRef(onTile);
	tileHandler.current = onTile;
	const onTileStable = useRef((id: number, what: TileAct, event: MouseEvent): void => tileHandler.current(id, what, event)).current;

	const viewed = view ? data.rows.get(view.ids[view.index]) : undefined;
	const step = async (delta: number): Promise<void> => {
		if (!view) return;
		const next = view.index + delta;
		if (next < 0) return;
		let ids = view.ids;
		if (next >= ids.length) {
			const added = await loadPage();
			if (added.length == 0) return;
			ids = [...ids, ...added];
		}
		setNotice(null);
		setView({ ids, index: next });
		// The next arrow should not wait: fetch ahead when the end is near.
		if (next >= ids.length - 5 && !data.exhausted) loadPage().then(added => { if (added.length > 0) setView(now => now ? { ...now, ids: [...now.ids, ...added.filter(id => !now.ids.includes(id))] } : now); });
	};

	// A decision made in the viewer can move on by itself.
	const mark = async (field: ModField): Promise<void> => {
		if (!viewed) return;
		const value = viewed[field] == 1 ? 0 : 1;
		const problem = await act([viewed.id], field, value);
		if (problem == '' && advance && value == 1 && (field == 'checked' || field == 'nsfw')) step(1);
	};
	const closeViewer = (): void => {
		const id = viewed?.id;
		setView(null);
		setNotice(null);
		requestAnimationFrame(() => {
			videos.reconcile();
			grid.current?.querySelector<HTMLElement>(`[data-id="${id}"] [data-open], [data-id="${id}"] .nc-mod-spent button`)?.focus();
		});
	};

	const clearSpent = (): void => {
		for (const id of data.spent.keys()) data.rows.delete(id);
		data.spent.clear();
		draw();
		videos.reconcile();
	};

	const pickAll = (): void => { data.picking.forget(); for (const id of order()) data.picked.add(id); draw(); };
	const pickNone = (): void => { data.picking.forget(); data.picked.clear(); draw(); };

	const applyPubkey = (value: string): void => {
		window.clearTimeout(pubkeyTimer.current);
		setPubkeyText(value);
		setPubkeyError('');
		pubkeyTimer.current = window.setTimeout(() => {
			const pubkey = value.trim();
			if (pubkey != '' && !isSearchable(pubkey)) { setPubkeyError('Write a name, a whole key or a whole hash'); return; }
			setFilters(now => {
				if (now.pubkey == pubkey) return now;
				// What is looked for can be in any state, so all of them show. Without a search the queue is as it was.
				if (now.pubkey == '') { beforeSearch.current = now; return { ...now, facets: { ...PRESETS.all }, mimetype: '', category: '', reported: false, pubkey }; }
				const before = beforeSearch.current;
				if (pubkey != '' || !before) return { ...now, pubkey };
				beforeSearch.current = null;
				return { ...before, sort: now.sort, since: now.since, until: now.until, pubkey };
			});
		}, 400);
	};
	const applyMonths = (from: string, to: string): void => {
		setMonths({ from, to });
		setFilters(now => ({ ...now, ...monthRange(from, to) }));
	};

	const picked = [...data.picked];
	// While the viewer is open the answers are read in it.
	const told = view ? null : notice;
	const preset = presetOf(filters.facets);
	// Filters set inside the folded panel: its button says so.
	const narrowed = (preset == '' ? 1 : 0) + (filters.pubkey != '' ? 1 : 0) + (months.from != '' || months.to != '' ? 1 : 0);
	const anyBanned = picked.some(id => data.rows.get(id)?.banned == 1);
	const first = data.rows.size == 0 && data.loading;
	const known = (facets.mimetypes || []).map(item => String(item.mimetype || ''));

	return (
		<div class="nc-mod" ref={root} data-picking={picked.length > 0 ? '' : undefined}>
			<div class="nc-mod-filters">
				<label>Status
					<select class="nc-input nc-select" value={filters.reported ? 'reported' : preset || 'custom'} onChange={e => { const status = e.currentTarget.value; setFilters(now => status == 'reported' ? { ...now, facets: { ...PRESETS.all }, mimetype: '', reported: true } : { ...now, facets: { ...PRESETS[status as ModStatus] }, mimetype: now.reported ? 'visual' : now.mimetype, reported: false }); }}>
						<option value="reported">Reported, to handle</option>
						{STATUSES.map(item => <option key={item[0]} value={item[0]}>{item[1]}</option>)}
						{preset == '' && !filters.reported && <option value="custom" disabled>Custom, in more options</option>}
					</select>
				</label>
				{filters.facets.banned == '1' && (
					<label>Ban category
						<select class="nc-input nc-select" value={filters.category} onChange={e => { const category = e.currentTarget.value; setFilters(now => ({ ...now, category })); }}>
							<option value="">All categories</option>
							{categories.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}
						</select>
					</label>
				)}
				<label>Type
					<select class="nc-input nc-select" value={filters.mimetype} onChange={e => { const mimetype = e.currentTarget.value; setFilters(now => ({ ...now, mimetype })); }}>
						{LENSES.map(item => <option key={item[0]} value={item[0]}>{item[1]}</option>)}
						{(facets.mimetypes || []).map(item => <option key={String(item.mimetype)} value={String(item.mimetype || '')}>{String(item.mimetype || 'unknown')} ({Number(item.count).toLocaleString('en')})</option>)}
						{!LENSES.some(item => item[0] == filters.mimetype) && !known.includes(filters.mimetype) && <option value={filters.mimetype}>{filters.mimetype}</option>}
					</select>
				</label>
				<label class="nc-mod-order">Order
					<select class="nc-input nc-select" value={filters.sort} onChange={e => { const sort = e.currentTarget.value as ModSort; setFilters(now => ({ ...now, sort })); }}>
						{ORDERS.map(item => <option key={item[0]} value={item[0]}>{item[1]}</option>)}
					</select>
				</label>
				<div class="nc-columns" role="group" aria-label="Columns">
					<button type="button" class="nc-button nc-button-small" aria-label="Fewer columns, bigger files" title="Fewer columns" disabled={shownColumns == 1} onClick={() => stepColumns(-1)}>−</button>
					<output aria-live="polite">{shownColumns} <span>{shownColumns == 1 ? 'column' : 'columns'}</span></output>
					<button type="button" class="nc-button nc-button-small" aria-label="More columns, smaller files" title="More columns" disabled={shownColumns == 12} onClick={() => stepColumns(1)}>+</button>
				</div>
				<button type="button" class="nc-button nc-button-small" aria-expanded={more} aria-controls="mod-panel" onClick={() => setMore(!more)}>{more ? 'Fewer options' : `More options${narrowed > 0 ? ` (${narrowed} on)` : ''}`}</button>
				<button type="button" class="nc-button nc-button-small" title="Read the queue again" onClick={() => reset(true)}>Reload</button>
				<p class="nc-mod-counter" aria-live="polite">{counterParts(filters.reported ? 'reported' : preset, pending, total, data.rows.size - data.spent.size, data.spent.size).join(' · ')}</p>
			</div>

			<div class="nc-mod-filters nc-mod-panel" id="mod-panel" hidden={!more}>
				{CONDITIONS.map(item => (
					<label key={item.key}>{item.label}
						<select class="nc-input nc-select" value={filters.facets[item.key]} onChange={e => { const value = e.currentTarget.value; setFilters(now => ({ ...now, facets: withFacet(now.facets, item.key, value) })); }}>
							<option value="">Any</option>
							<option value="1">{item.yes}</option>
							<option value="0">{item.no}</option>
						</select>
					</label>
				))}
				<label>Top uploaders
					<select class="nc-input nc-select" value={(facets.pubkeys || []).some(item => item.pubkey == filters.pubkey) ? filters.pubkey : ''} onChange={e => { const pubkey = e.currentTarget.value; setPubkeyText(pubkey); setPubkeyError(''); setFilters(now => ({ ...now, pubkey })); }}>
						<option value="">All uploaders</option>
						{(facets.pubkeys || []).map(item => <option key={String(item.pubkey)} value={String(item.pubkey || '')}>{item.username ? String(item.username) : `${String(item.pubkey || '').slice(0, 12)}…`} ({Number(item.count).toLocaleString('en')})</option>)}
					</select>
				</label>
				<div class="nc-mod-search">
					<label for="mod-search">Name, pubkey or file hash</label>
					<PeopleInput id="mod-search" value={pubkeyText} invalid={pubkeyError != ''} describedBy="mod-pubkey-error" onChange={applyPubkey} />
					<span class="nc-mod-field-error" id="mod-pubkey-error" role="status">{pubkeyError}</span>
				</div>
				<label title="One month: fill the first box. Fill the second to make it a range, both ends included.">Month
					<input class="nc-input" type="month" value={months.from} onChange={e => applyMonths(e.currentTarget.value, months.to)} />
				</label>
				<label>To
					<input class="nc-input" type="month" value={months.to} onChange={e => applyMonths(months.from, e.currentTarget.value)} />
				</label>
				<label class="nc-mod-opt" title="Plays the videos in view, muted and looping. Files over 120 MB stay still: open them in the viewer."><input type="checkbox" checked={autoplay} onChange={e => { const value = e.currentTarget.checked; setAutoplay(value); store(STORE.autoplay, value ? '1' : '0'); videos.setAutoplay(value); }} /> Autoplay videos</label>
				<label class="nc-mod-opt">Speed
					<select class="nc-input nc-select" value={speed} onChange={e => { const value = e.currentTarget.value; setSpeed(value); store(STORE.speed, value); videos.setSpeed(Number(value)); }}>
						{SPEEDS.map(item => <option key={item} value={item}>{item}×</option>)}
					</select>
				</label>
				<label class="nc-mod-opt" title="Blurs everything not reviewed yet; pointing at a card reveals it. For when the screen is shared."><input type="checkbox" checked={blur} onChange={e => { const value = e.currentTarget.checked; setBlur(value); store(STORE.blur, value ? '1' : '0'); }} /> Blur unreviewed</label>
			</div>

			<div class="nc-dt-actions nc-mod-bulk">
				{picked.length == 0 && data.rows.size > data.spent.size && <button type="button" class="nc-button nc-button-small" onClick={pickAll}>Select all loaded</button>}
				{picked.length == 0 && data.spent.size > 0 && <button type="button" class="nc-button nc-button-small" title="Take the processed files off the grid. Nothing moves until this is pressed." onClick={clearSpent}>Clear processed ({data.spent.size})</button>}
				{picked.length > 0 && <ActionBar count={picked.length} label="Actions on the selected files" busy={data.busy.size > 0} onClear={pickNone} onAll={pickAll} actions={[
					{ key: 'checked', label: 'Mark checked', main: true, run: () => act(picked, 'checked', 1) },
					{ key: 'nsfw', label: 'Mark NSFW', main: true, title: 'Checked and hidden from the public listings. Still reachable by direct URL.', run: () => act(picked, 'nsfw', 1) },
					...(picked.some(id => data.rows.get(id)?.reports) ? [{ key: 'dismiss', label: 'Dismiss reports', main: true, title: 'They were looked at and the files stay', run: () => dismiss(picked) }] : []),
					{ key: 'activate', label: 'Activate', run: () => askActive(picked, 1) },
					{ key: 'deactivate', label: 'Deactivate', run: () => askActive(picked, 0) },
					{ key: 'ban', label: 'Ban', main: true, danger: true, run: () => askBan(picked) },
					...(anyBanned ? [{ key: 'category', label: 'Change category', run: () => askRecategorize(picked) }] : []),
					{ key: 'delete', label: 'Delete', danger: true, title: 'Delete the files and their records for good. Cannot be undone.', run: () => askDelete(picked) },
					{ key: 'retry', label: 'Retry notification', title: 'Put pending or failed notifications of the selection back in the queue', run: () => retry(picked) },
				]} />}
				<p class="nc-dt-notice" role="status" tabIndex={-1} data-focus-home data-state={failure != '' ? 'bad' : told ? (told.ok ? 'ok' : 'bad') : ''}>
					{failure != '' ? <>{failure}. <button type="button" class="nc-linkbutton" onClick={() => { setFailure(''); loadPage(); }}>Try again</button></> : told?.message}
					{failure == '' && told?.batch && <> <button type="button" class="nc-linkbutton" onClick={() => undo(told.batch as Map<number, ModPrevious>)}>Undo</button></>}
				</p>
			</div>

			<ul class="nc-mod-grid" ref={grid} tabIndex={-1} data-blur={blur ? '' : undefined} aria-busy={data.loading}>
				{[...data.rows.values()].map(row => <Tile key={row.id} row={row} picked={data.picked.has(row.id)} busy={data.busy.has(row.id)} spent={data.spent.get(row.id)?.label || null} videos={videos} on={onTileStable} />)}
				{first && Array.from({ length: 18 }, (_, i) => <li key={`wait-${i}`} class="nc-mod-tile nc-skel" aria-hidden="true"></li>)}
			</ul>
			{data.rows.size == 0 && !data.loading && failure == '' && <p class="nc-mod-empty">Nothing to review with these filters.</p>}

			<div class="nc-mod-more">
				{data.loading && !first && <span class="nc-dash-hint" role="status">Loading more…</span>}
				{!data.loading && !data.exhausted && data.rows.size > 0 && <button type="button" class="nc-button nc-button-small" onClick={() => loadPage()}>Load more</button>}
				{data.exhausted && data.rows.size > 0 && <span class="nc-dash-hint">End of the queue for this filter.</span>}
			</div>
			<div ref={sentinel} aria-hidden="true"></div>

			{view && viewed && (
				<Viewer row={viewed} position={`${view.index + 1} / ${view.ids.length}${data.exhausted ? '' : '+'}${data.loading ? ' …' : ''}`} first={view.index == 0} last={data.exhausted && view.index >= view.ids.length - 1}
					busy={data.busy.has(viewed.id)} notice={notice} paused={question != null}
					onStep={step} onToggle={mark} onBan={() => { if (viewed.banned != 1) askBan([viewed.id]); }} onRecategorize={() => askRecategorize([viewed.id])}
					onClose={closeViewer}>
					<label class="nc-check"><input type="checkbox" checked={advance} onChange={e => { const value = e.currentTarget.checked; setAdvance(value); store(STORE.advance, value ? '1' : '0'); }} /> Go to the next file after a decision</label>
				</Viewer>
			)}
			{question && <AskDialog ask={question.ask} categories={categories} busy={asking} error={askError} onConfirm={answer} onCancel={() => { setQuestion(null); setAskError(''); }} />}
		</div>
	);
};

export { Queue };
