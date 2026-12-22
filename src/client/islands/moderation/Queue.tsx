import { useEffect, useRef, useState } from 'preact/hooks';
import { getJson, postJson } from '../../lib/dash-api.js';
import { countOf } from '../../lib/dash-format.js';
import { applyField, counterParts, isPending, isRetryable, matchesStatus, monthRange, previousOf, queryOf, spentLabel, toRow, trackPending, undoSteps } from '../../lib/mod-queue.js';
import type { ModField, ModFilters, ModPending, ModPrevious, ModRow, ModStatus } from '../../lib/mod-queue.js';
import { AskDialog } from '../dashboard/AskDialog.js';
import type { Category } from '../dashboard/AskDialog.js';
import type { Ask, Given } from '../dashboard/actions.js';
import { Tile } from './Tile.js';
import type { TileAct } from './Tile.js';
import { Viewer } from './Viewer.js';
import { createVideos } from './videos.js';

type QueueProps = { categories: Category[] };

type Facets = { mimetypes?: { mimetype?: unknown; count?: unknown }[]; pubkeys?: { pubkey?: unknown; username?: unknown; count?: unknown }[]; pending?: { total?: unknown; visual?: unknown } };
type PageAnswer = { status?: string; message?: string; total?: unknown; rows?: Record<string, unknown>[]; facets?: Facets };
type Notice = { ok: boolean; message: string };
type Question = { ask: Ask; run: (given: Given) => Promise<string> };

const API = '/api/v2/admin';
const PAGE = 60;
// Ids per request of a bulk action.
const BATCH = 200;
const TABLE = 'filesData';

const STATUSES: [ModStatus, string][] = [['pending', 'Pending review'], ['checked', 'Checked (NSFW included)'], ['safe', 'Safe (checked, not NSFW)'], ['nsfw', 'NSFW (hidden from listings)'], ['active', 'Active'], ['inactive', 'Inactive'], ['banned', 'Banned'], ['all', 'All files']];
const LENSES: [string, string][] = [['visual', 'Image & video'], ['image/*', 'Images'], ['video/*', 'Videos'], ['audio/*', 'Audio'], ['', 'All types']];
const SPEEDS = ['1', '1.5', '2', '3', '5'];

// The same keys as the page this replaces, so its preferences carry over.
const STORE = { filters: 'moderationGalleryFilters', autoplay: 'moderationGalleryAutoplay', blur: 'moderationGallerySafetyBlur', speed: 'moderationGalleryVideoSpeed', size: 'moderationGalleryTileSize' };

const stored = (key: string): string | null => { try { return localStorage.getItem(key); } catch { return null; } };
const store = (key: string, value: string): void => { try { localStorage.setItem(key, value); } catch { /* storage blocked */ } };

const firstFilters = (): ModFilters => {
	const filters: ModFilters = { status: 'pending', mimetype: 'visual', category: '', pubkey: '', since: '', until: '' };
	try {
		const kept = JSON.parse(stored(STORE.filters) || '{}');
		if (STATUSES.some(item => item[0] == kept.status)) filters.status = kept.status;
		if (typeof kept.mimetype == 'string') filters.mimetype = kept.mimetype;
	} catch { /* what was stored is not ours */ }
	// A link from the overview (top uploader) opens the queue on one key.
	try {
		const pubkey = new URLSearchParams(location.search).get('pubkey') || '';
		if (/^[a-f0-9]{64}$/i.test(pubkey)) filters.pubkey = pubkey.toLowerCase();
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
		cursor: 0,
		exhausted: false,
		loading: false,
		// Every reset starts a new run: an answer of an older one is dropped.
		run: 0,
		needFacets: true,
		lastPicked: null as number | null,
	}).current;
	const [, redraw] = useState(0);
	const draw = (): void => redraw(n => n + 1);

	const [filters, setFilters] = useState<ModFilters>(firstFilters);
	const [months, setMonths] = useState({ from: '', to: '' });
	const [pubkeyText, setPubkeyText] = useState(filters.pubkey);
	const [total, setTotal] = useState<number | null>(null);
	const [pending, setPending] = useState<ModPending | null>(null);
	const [facets, setFacets] = useState<Facets>({});
	const [failure, setFailure] = useState('');
	const [notice, setNotice] = useState<Notice | null>(null);
	const [question, setQuestion] = useState<Question | null>(null);
	const [asking, setAsking] = useState(false);
	const [askError, setAskError] = useState('');
	const [more, setMore] = useState(false);
	const [view, setView] = useState<{ ids: number[]; index: number } | null>(null);
	const [size, setSize] = useState(() => stored(STORE.size) || '300');
	const [autoplay, setAutoplay] = useState(() => stored(STORE.autoplay) != '0');
	const [blur, setBlur] = useState(() => stored(STORE.blur) == '1');
	const [speed, setSpeed] = useState(() => SPEEDS.includes(stored(STORE.speed) || '') ? String(stored(STORE.speed)) : '2');

	const videos = useRef(createVideos(autoplay, Number(speed))).current;
	const grid = useRef<HTMLUListElement>(null);
	const sentinel = useRef<HTMLDivElement>(null);
	const datemark = useRef<HTMLDivElement>(null);
	const pubkeyTimer = useRef(0);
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
				if (answer.facets.pending) setPending({ total: Number(answer.facets.pending.total) || 0, visual: Number(answer.facets.pending.visual) || 0 });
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
			const answer = await getJson<PageAnswer>(`${API}/mediamoderation?${queryOf(live.current.filters, { limit: String(PAGE), ...(data.cursor > 0 ? { cursor: String(data.cursor) } : {}) })}`);
			if (run != data.run) return [];
			if (answer.status != 'success') throw new Error(answer.message || 'unexpected answer from the server');
			const rows = Array.isArray(answer.rows) ? answer.rows.map(toRow) : [];
			for (const row of rows) {
				if (data.cursor == 0 || row.id < data.cursor) data.cursor = row.id;
				if (data.rows.has(row.id)) continue;
				data.rows.set(row.id, row);
				added.push(row.id);
			}
			if (rows.length < PAGE) data.exhausted = true;
			setFailure('');
		} catch (e) {
			if (run != data.run) return [];
			setFailure(`Could not load the queue: ${e instanceof Error ? e.message : 'no answer'}. Nothing was changed.`);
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
		data.exhausted = false;
		data.loading = false;
		data.lastPicked = null;
		if (facetsToo) data.needFacets = true;
		videos.stopAll();
		setTotal(null);
		setFailure('');
		setNotice(null);
		loadPage();
	};

	// A new filter is a new grid. The status also changes what the facets count.
	const lastStatus = useRef(filters.status);
	useEffect(() => {
		reset(lastStatus.current != filters.status);
		lastStatus.current = filters.status;
		store(STORE.filters, JSON.stringify({ status: filters.status, mimetype: filters.mimetype }));
	}, [filters]);

	useEffect(() => {
		const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) loadPage(); }, { rootMargin: '400px' });
		if (sentinel.current) observer.observe(sentinel.current);
		// The date of the row in the middle of the screen: how far back the review got.
		let scheduled = false;
		const onScroll = (): void => {
			if (scheduled) return;
			scheduled = true;
			requestAnimationFrame(() => {
				scheduled = false;
				videos.reconcile();
				const mark = datemark.current;
				const box = grid.current?.getBoundingClientRect();
				if (!mark || !box) return;
				let date = '';
				for (const [fx, fy] of [[0.5, 0.5], [0.3, 0.45], [0.7, 0.55]]) {
					const tile = document.elementFromPoint(box.left + box.width * fx, window.innerHeight * fy)?.closest('.nc-mod-tile') as HTMLElement | null;
					date = tile ? (data.rows.get(Number(tile.dataset.id))?.date || '') : '';
					if (date != '') break;
				}
				mark.textContent = date.slice(0, 10);
				mark.hidden = date == '' || window.scrollY < 200;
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

	const postBulk = async (table: string, ids: number[], field: string, value: string, reason: string = '', category: string = ''): Promise<{ processed: number; failed: Set<number>; error: string }> => {
		const failed = new Set<number>();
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
		}
		return { processed, failed, error };
	};

	// What a write leaves on the grid: the row, the counters, and the tile greyed when it left the filter.
	const settle = (id: number, field: ModField, value: number, previous: ModPrevious): void => {
		const before = data.rows.get(id);
		if (!before) return;
		const after = applyField(before, field, value);
		data.rows.set(id, after);
		setPending(now => trackPending(now, before, after));
		const spent = data.spent.get(id);
		if (spent) {
			// Changed again from the viewer: undo still goes back to how it was found.
			data.spent.set(id, { label: spentLabel(field, value), previous: { ...previous, ...spent.previous } });
		} else if (!matchesStatus(after, live.current.filters.status)) {
			data.spent.set(id, { label: spentLabel(field, value), previous });
			data.picked.delete(id);
			setTotal(now => now != null && now > 0 ? now - 1 : now);
		}
	};

	const act = async (ids: number[], field: ModField, value: number, reason: string = '', category: string = ''): Promise<string> => {
		ids = ids.filter(id => data.rows.has(id));
		if (ids.length == 0) return '';
		const before = new Map(ids.map(id => [id, previousOf(data.rows.get(id) as ModRow, field)]));
		setBusy(ids, true);
		const { processed, failed, error } = await postBulk(TABLE, ids, field, String(value), reason, category);
		for (const id of ids) {
			if (failed.has(id)) continue;
			settle(id, field, value, before.get(id) || {});
			if (field == 'banned' && value == 1) data.rows.set(id, { ...(data.rows.get(id) as ModRow), bancategory: category });
		}
		setBusy(ids, false);
		videos.reconcile();
		const problem = failed.size > 0 ? `${countOf(failed.size, 'file')} could not be updated${error != '' ? `: ${error}` : ''}` : '';
		setNotice(problem != '' ? { ok: false, message: problem } : { ok: true, message: `${countOf(processed, 'file')} updated` });
		return problem;
	};

	const undo = async (id: number): Promise<void> => {
		const spent = data.spent.get(id);
		if (!spent || !data.rows.has(id)) return;
		setBusy([id], true);
		let problem = '';
		for (const [field, value] of undoSteps(spent.previous)) {
			const { processed, failed, error } = await postBulk(TABLE, [id], field, String(value));
			if (processed == 0 || failed.has(id)) { problem = error || 'the server refused'; break; }
			const before = data.rows.get(id) as ModRow;
			const after: ModRow = { ...before, [field]: value };
			data.rows.set(id, after);
			setPending(now => trackPending(now, before, after));
		}
		if (problem == '') {
			data.spent.delete(id);
			if (matchesStatus(data.rows.get(id) as ModRow, live.current.filters.status)) setTotal(now => now != null ? now + 1 : now);
		}
		setBusy([id], false);
		setNotice(problem != '' ? { ok: false, message: `Could not undo this file: ${problem}` } : { ok: true, message: 'File restored' });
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
			const ids = order();
			const from = data.lastPicked != null ? ids.indexOf(data.lastPicked) : -1;
			const to = ids.indexOf(id);
			if (event.shiftKey && from != -1 && to != -1 && from != to) {
				for (let i = Math.min(from, to); i <= Math.max(from, to); i++) data.picked.add(ids[i]);
			} else if (data.picked.has(id)) {
				data.picked.delete(id);
			} else {
				data.picked.add(id);
			}
			data.lastPicked = id;
			draw();
		}
		else if (what == 'checked') act([id], 'checked', row.checked == 1 ? 0 : 1);
		else if (what == 'nsfw') act([id], 'nsfw', row.nsfw == 1 ? 0 : 1);
		else if (what == 'active') act([id], 'active', row.active == 1 ? 0 : 1);
		else if (what == 'ban') askBan([id]);
		else if (what == 'delete') askDelete([id]);
		else if (what == 'retry') retry([id]);
		else if (what == 'undo') undo(id);
		else if (what == 'open') openViewer(id);
	};
	const tileHandler = useRef(onTile);
	tileHandler.current = onTile;
	const onTileStable = useRef((id: number, what: TileAct, event: MouseEvent): void => tileHandler.current(id, what, event)).current;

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

	const clearSpent = (): void => {
		for (const id of data.spent.keys()) data.rows.delete(id);
		data.spent.clear();
		draw();
		videos.reconcile();
	};

	const pickAll = (): void => { for (const id of order()) data.picked.add(id); draw(); };
	const pickNone = (): void => { data.picked.clear(); draw(); };

	const applyPubkey = (value: string): void => {
		window.clearTimeout(pubkeyTimer.current);
		setPubkeyText(value);
		pubkeyTimer.current = window.setTimeout(() => {
			const pubkey = value.trim();
			if (pubkey != '' && !/^[a-f0-9]{64}$/i.test(pubkey) && !pubkey.startsWith('npub')) { setFailure('A pubkey is 64 hex characters or an npub'); return; }
			setFilters(now => now.pubkey == pubkey ? now : { ...now, pubkey });
		}, 400);
	};
	const applyMonths = (from: string, to: string): void => {
		setMonths({ from, to });
		setFilters(now => ({ ...now, ...monthRange(from, to) }));
	};

	const picked = [...data.picked];
	// Filters set inside the folded panel: its button says so.
	const narrowed = (filters.pubkey != '' ? 1 : 0) + (months.from != '' || months.to != '' ? 1 : 0);
	const anyBanned = picked.some(id => data.rows.get(id)?.banned == 1);
	const viewed = view ? data.rows.get(view.ids[view.index]) : undefined;
	const first = data.rows.size == 0 && data.loading;
	const known = (facets.mimetypes || []).map(item => String(item.mimetype || ''));

	return (
		<div class="nc-mod" data-picking={picked.length > 0 ? '' : undefined}>
			<div class="nc-mod-filters">
				<label>Status
					<select class="nc-input nc-select" value={filters.status} onChange={e => { const status = e.currentTarget.value as ModStatus; setFilters(now => ({ ...now, status })); }}>
						{STATUSES.map(item => <option key={item[0]} value={item[0]}>{item[1]}</option>)}
					</select>
				</label>
				{filters.status == 'banned' && (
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
				<button type="button" class="nc-button nc-button-small" aria-expanded={more} aria-controls="mod-panel" onClick={() => setMore(!more)}>{more ? 'Fewer options' : `More options${narrowed > 0 ? ` (${narrowed} on)` : ''}`}</button>
				<button type="button" class="nc-button nc-button-small" title="Read the queue again" onClick={() => reset(true)}>Reload</button>
				<p class="nc-mod-counter" aria-live="polite">{counterParts(filters.status, pending, total, data.rows.size - data.spent.size, data.spent.size).join(' · ')}</p>
			</div>

			<div class="nc-mod-filters nc-mod-panel" id="mod-panel" hidden={!more}>
				<label>Top uploaders
					<select class="nc-input nc-select" value={(facets.pubkeys || []).some(item => item.pubkey == filters.pubkey) ? filters.pubkey : ''} onChange={e => { const pubkey = e.currentTarget.value; setPubkeyText(pubkey); setFilters(now => ({ ...now, pubkey })); }}>
						<option value="">All uploaders</option>
						{(facets.pubkeys || []).map(item => <option key={String(item.pubkey)} value={String(item.pubkey || '')}>{item.username ? String(item.username) : `${String(item.pubkey || '').slice(0, 12)}…`} ({Number(item.count).toLocaleString('en')})</option>)}
					</select>
				</label>
				<label>Pubkey (hex or npub)
					<input class="nc-input" type="search" value={pubkeyText} placeholder="filter by pubkey" autocomplete="off" spellcheck={false} onInput={e => applyPubkey(e.currentTarget.value)} />
				</label>
				<label title="One month: fill the first box. Fill the second to make it a range, both ends included.">Month
					<input class="nc-input" type="month" value={months.from} onChange={e => applyMonths(e.currentTarget.value, months.to)} />
				</label>
				<label>To
					<input class="nc-input" type="month" value={months.to} onChange={e => applyMonths(months.from, e.currentTarget.value)} />
				</label>
				<label>Tiles
					<select class="nc-input nc-select" value={size} onChange={e => { setSize(e.currentTarget.value); store(STORE.size, e.currentTarget.value); requestAnimationFrame(videos.reconcile); }}>
						<option value="225">S</option><option value="300">M</option><option value="420">L</option>
					</select>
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
				{picked.length == 0 && (
					<>
						<button type="button" class="nc-button nc-button-small" disabled={data.rows.size == 0} onClick={pickAll}>Select all loaded</button>
						{data.spent.size > 0 && <button type="button" class="nc-button nc-button-small" title="Take the processed cards off the grid. Nothing moves until this is pressed." onClick={clearSpent}>Clear processed ({data.spent.size})</button>}
					</>
				)}
				{picked.length > 0 && (
					<div class="nc-dt-picked" role="group" aria-label="Actions on the selected files">
						<span class="nc-dt-count">{picked.length.toLocaleString('en')} selected</span>
						<button type="button" class="nc-button nc-button-small" onClick={() => act(picked, 'checked', 1)}>Mark checked</button>
						<button type="button" class="nc-button nc-button-small" title="Checked and hidden from the public listings. Still reachable by direct URL." onClick={() => act(picked, 'nsfw', 1)}>Mark NSFW</button>
						<button type="button" class="nc-button nc-button-small" onClick={() => askActive(picked, 1)}>Activate</button>
						<button type="button" class="nc-button nc-button-small" onClick={() => askActive(picked, 0)}>Deactivate</button>
						<button type="button" class="nc-button nc-button-small" data-tone="danger" onClick={() => askBan(picked)}>Ban</button>
						{anyBanned && <button type="button" class="nc-button nc-button-small" onClick={() => askRecategorize(picked)}>Change category</button>}
						<button type="button" class="nc-button nc-button-small" data-tone="danger" title="Delete the files and their records for good. Cannot be undone." onClick={() => askDelete(picked)}>Delete</button>
						<button type="button" class="nc-button nc-button-small" title="Put pending or failed notifications of the selection back in the queue" onClick={() => retry(picked)}>Retry notification</button>
						<button type="button" class="nc-linkbutton" onClick={pickAll}>Select all loaded</button>
						<button type="button" class="nc-linkbutton" onClick={pickNone}>Clear selection</button>
					</div>
				)}
			</div>

			<p class="nc-dash-hint nc-dt-notice" role="status" data-state={failure != '' ? 'bad' : notice && !view ? (notice.ok ? 'ok' : 'bad') : ''}>{failure != '' ? failure : notice && !view ? notice.message : ''}</p>

			<ul class="nc-mod-grid" ref={grid} style={{ '--mod-tile': `${size}px` }} data-blur={blur ? '' : undefined} aria-busy={data.loading}>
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
			<div class="nc-mod-datemark" ref={datemark} hidden aria-hidden="true"></div>

			{view && viewed && (
				<Viewer row={viewed} position={`${view.index + 1} / ${view.ids.length}${data.exhausted ? '' : '+'}${data.loading ? ' …' : ''}`} first={view.index == 0} last={data.exhausted && view.index >= view.ids.length - 1}
					busy={data.busy.has(viewed.id)} notice={notice} paused={question != null}
					onStep={step} onToggle={field => act([viewed.id], field, viewed[field] == 1 ? 0 : 1)} onBan={() => { if (viewed.banned != 1) askBan([viewed.id]); }} onRecategorize={() => askRecategorize([viewed.id])}
					onClose={() => { setView(null); setNotice(null); requestAnimationFrame(videos.reconcile); }} />
			)}
			{question && <AskDialog ask={question.ask} categories={categories} busy={asking} error={askError} onConfirm={answer} onCancel={() => { setQuestion(null); setAskError(''); }} />}
		</div>
	);
};

export { Queue };
