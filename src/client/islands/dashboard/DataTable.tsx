import { useEffect, useRef, useState } from 'preact/hooks';
import { getJson, postJson } from '../../lib/dash-api.js';
import { settingsFetch } from '../../lib/settings-confirm.js';
import { countOf, fieldLabel, flagWord, inSentence, lastOffset, moduleDataUrl, plural, rowKey, rowsToCsv, text, unixToLocal } from '../../lib/dash-format.js';
import type { Row, TableQuery } from '../../lib/dash-format.js';
import { openContextMenu } from '../../lib/context-menu.js';
import type { MenuItem } from '../../lib/context-menu.js';
import { useMenu } from '../../lib/admin-hooks.js';
import { pollVisible } from '../../lib/poll.js';
import type { DashColumn, DashFilter, DashTable } from '../../../lib/frontend/dashboard.js';
import { ActionBar } from './ActionBar.js';
import type { BarAction } from './ActionBar.js';
import { isNudityReport, reportWords, actionsFor, named } from './actions.js';
import type { ActionSpec, Ask, Given } from './actions.js';
import { AskDialog } from './AskDialog.js';
import { setNavCount } from '../../lib/nav-badge.js';
import { fileOf, nextReport } from '../../lib/next-report.js';
import type { Category } from './AskDialog.js';
import { Cell } from './Cell.js';
import { EditDialog } from './EditDialog.js';
import { createPicking } from '../../lib/pick.js';
import { FileViewer } from './FileViewer.js';
import { sizeText } from '../../../lib/frontend/size.js';

// outside: the value of a filter that is chosen somewhere else on the page.
type DataTableProps = { table: DashTable; categories: Category[]; outside?: { field: string; value: string; name: string; clear: () => void } };
// waiting: how many reported files are still to handle, with the reports.
type Page = { rows: Row[]; total: number; totalNotFiltered: number; waiting?: number; searched?: number };
type Notice = { ok: boolean; message: string };
type Open =
	| { kind: 'ask'; action: ActionSpec; rows: Row[]; ask: Ask }
	| { kind: 'edit'; row: Row | null }
	| null;

const SIZES = [25, 50, 100];
const API = '/api/v2/admin';

// The files a report or a ban is about, as the viewer knows them. Banning is up to the page: a report is accepted.
const STORED_FILES = { id: 'filesData', module: 'media', object: 'file', actions: [] };

// A stored value in the details of a row, written as its column writes it.
const factOf = (columns: DashColumn[], field: string, value: unknown): { label: string; value: string } => {
	const column = columns.find(item => item.field == field);
	const read = column?.kind == 'time' ? unixToLocal(value) : column?.kind == 'flag' ? flagWord(value) : field == 'filebytes' ? sizeText(Number(value)) : text(value);
	return { label: column ? column.label : fieldLabel(field), value: read == '' ? '—' : read };
};

// The switches a table starts with on, e.g. only the open reports.
const defaultFilters = (filters: DashFilter[]): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const filter of filters) if (filter.on && filter.value) out[filter.field] = filter.value;
	return out;
};

// Page, order, search and filters travel in the address, so a reload or a
// shared link opens the same view.
const readQuery = (table: DashTable): TableQuery => {
	const params = new URLSearchParams(location.search);
	const size = Number(params.get('size'));
	const limit = SIZES.includes(size) ? size : SIZES[0];
	const page = Math.max(1, Math.floor(Number(params.get('page')) || 1));
	const sort = params.get('sort') || '';
	const filters = params.has('f') ? {} as Record<string, string> : defaultFilters(table.filters);
	for (const filter of table.filters) {
		const value = params.get(`f.${filter.field}`);
		if (value != null && value != '') filters[filter.field] = value;
	}
	return {
		offset: (page - 1) * limit,
		limit,
		sort: sort == 'id' || table.columns.some(column => column.field == sort) ? sort : '',
		order: params.get('order') == 'asc' ? 'asc' : 'desc',
		search: params.get('q') || '',
		filters,
	};
};

const writeQuery = (query: TableQuery): void => {
	const params = new URLSearchParams();
	if (query.search != '') params.set('q', query.search);
	if (query.sort != '') {
		params.set('sort', query.sort);
		params.set('order', query.order);
	}
	if (query.offset > 0) params.set('page', String(query.offset / query.limit + 1));
	if (query.limit != SIZES[0]) params.set('size', String(query.limit));
	// "f" says the filters are the ones listed, even when that is none of them.
	params.set('f', '1');
	for (const [field, value] of Object.entries(query.filters)) if (value != '') params.set(`f.${field}`, value);
	history.replaceState(null, '', `${location.pathname}?${params}`);
};

const readColumns = (table: DashTable): string[] => {
	try {
		const saved = JSON.parse(localStorage.getItem(`dash-columns:${table.slug}`) || 'null');
		if (Array.isArray(saved)) return saved.filter(field => table.columns.some(column => column.field == field));
	} catch {
		// Private mode or a broken value: the defaults.
	}
	return table.columns.filter(column => !column.hidden).map(column => column.field);
};

/**
 * One table of the dashboard against /admin/moduledata: the server pages,
 * orders, searches and filters; this draws the page it gets, keeps the
 * selection and runs the actions on it.
 */
const DataTable = ({ table, categories, outside }: DataTableProps) => {
	const [query, setQuery] = useState<TableQuery>(() => readQuery(table));
	const [page, setPage] = useState<Page | null>(null);
	const [loading, setLoading] = useState(true);
	const [failure, setFailure] = useState('');
	const [selected, setSelected] = useState<string[]>([]);
	const [details, setDetails] = useState<string[]>([]);
	const [shown, setShown] = useState<string[]>(() => readColumns(table));
	const [search, setSearch] = useState(query.search);
	const [open, setOpen] = useState<Open>(null);
	const [viewing, setViewing] = useState<Row | null>(null);
	// The file a report or a ban is about, open in the viewer.
	const [peek, setPeek] = useState<{ row: Row; file: Row; said?: Notice | null } | null>(null);
	// The reports still to handle after the one in sight, and the files gone through since the popup opened.
	const [left, setLeft] = useState<Page | null>(null);
	const seenReports = useRef(new Set<string>());
	const moving = useRef(false);
	const [busy, setBusy] = useState(false);
	const [dialogError, setDialogError] = useState('');
	const [notice, setNotice] = useState<Notice | null>(null);
	const [objects, setObjects] = useState<Record<string, boolean> | null>(null);
	const root = useRef<HTMLDivElement>(null);
	const menu = useMenu();
	const scroller = useRef<HTMLDivElement>(null);
	const request = useRef(0);
	const live = useRef({ query, open, viewing, peek });
	live.current = { query, open, viewing, peek };

	const actions = actionsFor(table.actions);
	const canAdd = table.actions.includes('add');
	const canEdit = table.actions.includes('edit');
	const columns = table.columns.filter(column => shown.includes(column.field));
	const rows = page?.rows || [];
	const picked = rows.filter((row, index) => selected.includes(rowKey(row, index)));
	const filtered = query.search != '' || Object.values(query.filters).some(value => value != '');

	const load = async (quiet: boolean = false): Promise<void> => {
		const mine = ++request.current;
		if (!quiet) setLoading(true);
		try {
			const data = await getJson<Page>(moduleDataUrl(table.module, live.current.query));
			if (typeof data.waiting == 'number') setNavCount(table.slug, data.waiting);
			if (mine != request.current) return;
			const next = { rows: Array.isArray(data.rows) ? data.rows : [], total: Number(data.total) || 0, totalNotFiltered: Number(data.totalNotFiltered) || 0, searched: Number(data.searched) || 0 };
			// Past the end, by a link or because the last rows were deleted: the page that is last now.
			if (next.rows.length == 0 && next.total > 0 && live.current.query.offset > 0) {
				setQuery(now => ({ ...now, offset: lastOffset(next.total, now.limit) }));
				return;
			}
			// The row being edited is gone, and its form with it.
			const editing = live.current.open?.kind == 'edit' ? live.current.open.row : null;
			if (editing && !next.rows.some(row => row.id == editing.id)) setOpen(null);
			setPage(next);
			setFailure('');
			// A selected row that left the page is not selected any more.
			setSelected(current => current.filter(key => next.rows.some((row, index) => rowKey(row, index) == key)));
			if (table.id == 'bannedData') loadObjects(next.rows);
		} catch (e) {
			if (mine != request.current) return;
			setFailure(e instanceof Error ? e.message : 'No answer from the server');
			if (quiet) throw e;
		} finally {
			if (mine == request.current) setLoading(false);
		}
	};

	// Whether each ban's file is still on storage: one request for the page on screen.
	const loadObjects = async (list: Row[]): Promise<void> => {
		const ids = list.map(row => Number(row.id)).filter(id => id > 0);
		if (ids.length == 0) return;
		const answer = await postJson(`${API}/objectstatus`, { ids });
		setObjects(answer.ok && answer.data.objects ? answer.data.objects as Record<string, boolean> : {});
	};

	useEffect(() => {
		writeQuery(query);
		load().catch(() => undefined);
	}, [query]);

	useEffect(() => {
		if (!root.current) return;
		// Not while a dialog is open: the rows under it would move.
		return pollVisible(root.current, table.poll, async () => { if (live.current.open == null && live.current.viewing == null && live.current.peek == null) await load(true); });
	}, []);

	// Columns out of sight to the right: the edge of the table says so.
	const markCut = (): void => {
		const box = scroller.current;
		if (box) box.toggleAttribute('data-cut', box.scrollWidth - box.clientWidth - box.scrollLeft > 4);
	};
	useEffect(markCut);
	useEffect(() => {
		window.addEventListener('resize', markCut);
		return () => window.removeEventListener('resize', markCut);
	}, []);

	// The search waits for a pause in the typing.
	useEffect(() => {
		if (search == query.search) return;
		const timer = setTimeout(() => setQuery(current => ({ ...current, search, offset: 0 })), 350);
		return () => clearTimeout(timer);
	}, [search]);

	const sortBy = (field: string): void => {
		setQuery(current => ({ ...current, offset: 0, sort: field, order: current.sort == field && current.order == 'asc' ? 'desc' : 'asc' }));
	};

	const setFilter = (field: string, value: string): void => {
		setQuery(current => ({ ...current, offset: 0, filters: { ...current.filters, [field]: value } }));
	};

	useEffect(() => {
		if (outside && (query.filters[outside.field] || '') != outside.value) setFilter(outside.field, outside.value);
	}, [outside?.value]);

	const clear = (): void => {
		outside?.clear();
		setSearch('');
		setQuery(current => ({ ...current, offset: 0, search: '', filters: {} }));
	};

	const toggleColumn = (field: string): void => {
		const next = shown.includes(field) ? shown.filter(item => item != field) : [...shown, field];
		setShown(next);
		try { localStorage.setItem(`dash-columns:${table.slug}`, JSON.stringify(next)); } catch { /* not kept */ }
	};

	// The last row picked by hand: with Shift, all from it to the one clicked.
	const picking = useRef(createPicking<string>()).current;
	const shift = useRef(false);
	const toggle = (key: string, range: boolean = false): void => {
		const added = range ? picking.range(rows.map(rowKey), key) : null;
		if (added) {
			setSelected(current => [...new Set([...current, ...added])]);
			return;
		}
		picking.note(key, !selected.includes(key));
		setSelected(current => current.includes(key) ? current.filter(item => item != key) : [...current, key]);
	};
	// A click with Ctrl or Shift on the row itself picks it, as in a file manager. Links and buttons keep theirs.
	const pickRow = (e: MouseEvent, key: string): void => {
		if (!(e.ctrlKey || e.metaKey || e.shiftKey) || (actions.length == 0 && !canEdit)) return;
		if (e.target instanceof Element && e.target.closest('a, button, input')) return;
		e.preventDefault();
		toggle(key, e.shiftKey);
	};
	const allPicked = rows.length > 0 && picked.length == rows.length;
	const toggleAll = (): void => { picking.forget(); setSelected(allPicked ? [] : rows.map(rowKey)); };

	const waitingReports = async (): Promise<Page> => getJson<Page>(moduleDataUrl(table.module, { ...live.current.query, offset: 0, limit: 100, filters: { ...live.current.query.filters, todo: '1' } }));

	// From one report to the next without leaving the popup. With none left it closes.
	const toNextReport = async (said: Notice | null): Promise<void> => {
		const at = live.current.peek;
		if (!at || moving.current) return;
		moving.current = true;
		seenReports.current.add(fileOf(at.row));
		const before = rows;
		try {
			const [now, waiting] = await Promise.all([getJson<Page>(moduleDataUrl(table.module, live.current.query)), waitingReports()]);
			let next = nextReport(at.row, before, now.rows || [], waiting.rows || [], seenReports.current);
			while (next) {
				const file = await storedFile(next);
				// Closed meanwhile: it stays closed.
				if (live.current.peek != at) return;
				if (file) {
					setLeft(waiting);
					setPeek({ row: next, file, said });
					load(true).catch(() => undefined);
					return;
				}
				seenReports.current.add(fileOf(next));
				next = nextReport(next, before, now.rows || [], waiting.rows || [], seenReports.current);
			}
			setPeek(null);
			setNotice({ ok: true, message: `${said ? `${said.message} ` : ''}${Number(waiting.total) > 0 ? 'You have been through all of these.' : 'No reports left to handle.'}` });
			load(true).catch(() => undefined);
		} catch (e) {
			setPeek(null);
			setNotice({ ok: false, message: `The next report could not be opened: ${e instanceof Error ? e.message : 'no answer'}` });
			load(true).catch(() => undefined);
		} finally {
			moving.current = false;
		}
	};

	const finish = (outcome: Notice): void => {
		if (outcome.ok && table.id == 'reportsData' && live.current.peek) {
			setOpen(null);
			setDialogError('');
			toNextReport(outcome);
			return;
		}
		setNotice(outcome);
		setOpen(null);
		setPeek(null);
		setDialogError('');
		load(true).catch(() => undefined);
	};

	const run = async (action: ActionSpec, on: Row[], given: Given): Promise<void> => {
		setBusy(true);
		setDialogError('');
		const outcome = await action.run(on, table, given);
		setBusy(false);
		// What is left stays selected, and its dialog open with the reason: confirming again only tries those.
		const left = outcome.left || on;
		if (!outcome.ok && outcome.left) setSelected(rows.map((row, index) => left.includes(row) ? rowKey(row, index) : '').filter(key => key != ''));
		const again = !outcome.ok && live.current.open != null && action.ask ? action.ask(left, table) : null;
		if (again) {
			setOpen({ kind: 'ask', action, rows: left, ask: again });
			setDialogError(outcome.message);
			load(true).catch(() => undefined);
			return;
		}
		finish(outcome);
	};

	const start = (action: ActionSpec, on: Row[]): void => {
		setNotice(null);
		setDialogError('');
		const ask = action.ask ? action.ask(on, table) : null;
		if (ask) setOpen({ kind: 'ask', action, rows: on, ask });
		else run(action, on, { input: '', category: '' });
	};

	const save = async (row: Row | null, changes: Record<string, string | number>): Promise<void> => {
		setBusy(true);
		setDialogError('');
		let failed = '';
		if (row == null) {
			const answer = await postJson(`${API}/insertrecord/`, { table: table.id, row: changes }, settingsFetch);
			if (!answer.ok) failed = answer.message;
		} else {
			// One field per request, as the endpoint takes them.
			for (const [field, value] of Object.entries(changes)) {
				const answer = await postJson(`${API}/updaterecord/`, { table: table.id, field, value, id: row.id }, settingsFetch);
				if (!answer.ok) { failed = `${field}: ${answer.message}`; break; }
			}
		}
		setBusy(false);
		if (failed != '') {
			setDialogError(failed);
			load(true).catch(() => undefined);
			return;
		}
		if (row != null) closeEdit();
		finish({ ok: true, message: row == null ? `The ${table.object} was added.` : `The ${named([row], table)} was saved.` });
	};

	const closeViewer = (): void => {
		const id = text(viewing?.id);
		setViewing(null);
		requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(`[data-file="${id}"]`)?.focus());
		load(true).catch(() => undefined);
	};

	// The file of a report or of a ban, as the files table has it.
	const storedFile = async (row: Row): Promise<Row | null> => {
		const id = Number(row.blob_id ?? row.originid);
		const found = await getJson<{ rows?: Row[] }>(moduleDataUrl('media', { offset: 0, limit: 25, sort: '', order: 'desc', search: text(row.blob_filename || row.originkey), filters: {} }));
		return (found.rows || []).find(item => Number(item.id) == id) || null;
	};
	const openStored = async (row: Row): Promise<void> => {
		setNotice(null);
		seenReports.current.clear();
		try {
			const [file, waiting] = await Promise.all([storedFile(row), table.id == 'reportsData' ? waitingReports() : null]);
			setLeft(waiting);
			if (file) setPeek({ row, file });
			else setNotice({ ok: false, message: 'The record of that file is gone.' });
		} catch (e) {
			setNotice({ ok: false, message: `The file could not be opened: ${e instanceof Error ? e.message : 'no answer'}` });
		}
	};
	const closePeek = (): void => {
		setPeek(null);
		load(true).catch(() => undefined);
	};

	// Every report still to handle about the file in the popup.
	const alike = peek && left ? left.rows.filter(row => fileOf(row) == fileOf(peek.row)) : [];
	const sameFile = alike.length > 0 ? alike : peek ? [peek.row] : [];

	// In the popup the answer is about the file: all its reports at once, with nothing more to confirm.
	const dismissFile: ActionSpec = {
		key: 'dismissfile', label: 'Dismiss', needs: 'one', done: 'dismissed',
		run: async on => {
			const answer = await postJson(`${API}/reports/dismiss`, { ids: [Number(on[0].blob_id)] });
			if (!answer.ok) return { ok: false, message: answer.message || 'The reports could not be dismissed' };
			const left = Number(answer.data.left) || 0;
			return { ok: true, message: `${countOf(Number(answer.data.dismissed) || 0, 'report')} dismissed.${left > 0 ? ` ${countOf(left, 'report')} left open for another file.` : ''}` };
		},
	};

	const deleteObject: ActionSpec = {
		key: 'deleteobject', label: 'Delete file', needs: 'one', danger: true, done: 'deleted',
		ask: () => ({ title: 'Delete the stored file', body: 'The file is removed from storage. The ban record stays.', note: 'This cannot be undone.', confirm: 'Delete the file', danger: true }),
		run: async (on) => {
			const answer = await postJson(`${API}/deleteobject`, { id: Number(on[0].id) });
			return { ok: answer.ok, message: answer.message || (answer.ok ? 'File deleted.' : 'Could not delete the file') };
		},
	};

	const exportCsv = (): void => {
		const fields = ['id', ...table.columns.map(column => column.field).filter(field => field != 'objectstatus')];
		const url = URL.createObjectURL(new Blob([rowsToCsv(fields, rows)], { type: 'text/csv;charset=utf-8' }));
		const link = document.createElement('a');
		link.href = url;
		link.download = `${table.slug}-page-${query.offset / query.limit + 1}.csv`;
		link.click();
		URL.revokeObjectURL(url);
	};

	const usable = (action: ActionSpec): string => {
		if (action.needs == 'one' && picked.length != 1) return 'Works on one row at a time';
		return action.blocked ? action.blocked(picked) : '';
	};

	const edit = (row: Row | null): void => { setNotice(null); setDialogError(''); setOpen({ kind: 'edit', row }); };
	const editing = open?.kind == 'edit' && open.row ? text(open.row.id) : '';
	// Closes the form and leaves the focus on the button of its row.
	const closeEdit = (): void => {
		setOpen(null);
		setDialogError('');
		if (editing != '') requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(`[data-edit="${CSS.escape(editing)}"]`)?.focus({ preventScroll: true }));
	};
	const barActions: BarAction[] = [
		...(canEdit ? [{ key: 'edit', label: 'Edit', main: true, why: picked.length == 1 ? '' : 'Works on one row at a time', run: () => edit(picked[0]) }] : []),
		...actions.map(action => ({ key: action.key, label: action.label, danger: action.danger, main: action.main, why: usable(action), run: () => start(action, picked) })),
	];
	const title = inSentence(table.title);

	// What a single row already is isn't offered: "Enable" on one that is enabled.
	const already = (key: string, row: Row): boolean => {
		const [field, value] = ({ check: ['checked', 1], uncheck: ['checked', 0], enable: ['active', 1], disable: ['active', 0], show: ['visibility', 1], hide: ['visibility', 0] } as Record<string, [string, number]>)[key] || [];
		return field != undefined && Number(row[field]) == value;
	};
	// The right button over a row: what the bar offers for it. Over a selection of several, for all of them.
	const openMenu = (e: MouseEvent, row: Row): void => {
		if (busy) return;
		const on = picked.length > 1 && picked.includes(row) ? picked : [row];
		const file = table.id == 'filesData' ? row.filename : '';
		const items: MenuItem[] = [
			...(file && on.length == 1 ? [{ label: 'Open', run: () => { setNotice(null); setViewing(row); } }] : []),
			...(table.id == 'registeredData' && row.hex && on.length == 1 ? [{ label: 'Public profile', run: () => { window.open(`/u/${encodeURIComponent(text(row.hex))}`, '_blank', 'noopener'); } }] : []),
			...(canEdit && on.length == 1 ? [{ label: 'Edit', run: () => edit(row) }] : []),
			...actions.filter(action => on.length > 1 || !already(action.key, row)).map(action => ({
				label: action.label,
				danger: action.danger,
				why: action.needs == 'one' && on.length != 1 ? 'Works on one row at a time' : action.blocked ? action.blocked(on) : '',
				run: () => start(action, on),
			})),
		];
		openContextMenu(e, on.length > 1 ? `Actions on ${on.length} ${plural(table.object)}` : `Actions on ${table.object} ${text(row.id)}`, items);
	};

	const pages = Math.max(1, Math.ceil((page?.total || 0) / query.limit));
	const current = Math.min(pages, query.offset / query.limit + 1);
	const goTo = (target: number): void => setQuery(now => ({ ...now, offset: (Math.min(pages, Math.max(1, target)) - 1) * now.limit }));
	const first = (page?.total || 0) == 0 ? 0 : query.offset + 1;
	const last = Math.min(query.offset + rows.length, page?.total || 0);

	const sortable = (column: DashColumn): boolean => column.kind != 'object';
	const head = (field: string, label: string, canSort: boolean, narrow: boolean, kind: string = '') => (
		<th key={field} scope="col" data-kind={kind} data-narrow={narrow ? '' : undefined} aria-sort={query.sort == field ? (query.order == 'asc' ? 'ascending' : 'descending') : undefined}>
			{canSort
				? <button type="button" class="nc-dt-sort" onClick={() => sortBy(field)}>{label}<span aria-hidden="true">{query.sort == field ? (query.order == 'asc' ? ' ↑' : ' ↓') : ''}</span></button>
				: label}
		</th>
	);

	return (
		<div class="nc-dt" ref={root} data-table={table.slug} data-picking={picked.length > 0 ? '' : undefined}>
			<div class="nc-dt-tools">
				<label class="nc-sr" for="dt-search">Search {title}</label>
				<input class="nc-input nc-dt-search" id="dt-search" type="search" placeholder={`Search ${title}`} value={search} spellcheck={false} onInput={e => setSearch(e.currentTarget.value)} />
				{table.filters.map(filter => filter.outside
					? outside && outside.value != '' && <button key={filter.field} type="button" class="nc-button nc-button-small nc-dt-outside" aria-label={`${outside.name}: show every ${filter.label}`} onClick={outside.clear}>{outside.name}<span aria-hidden="true">×</span></button>
					: filter.options
					? (
						<select key={filter.field} class="nc-input nc-select nc-dt-filter" aria-label={`Filter by ${filter.label}`} value={query.filters[filter.field] || ''} onChange={e => setFilter(filter.field, e.currentTarget.value)}>
							<option value="">All {filter.label}</option>
							{filter.options.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
						</select>
					)
					: (
						<label key={filter.field} class="nc-check">
							<input type="checkbox" checked={query.filters[filter.field] == filter.value} onChange={e => setFilter(filter.field, e.currentTarget.checked ? filter.value || '' : '')} />
							{filter.label}
						</label>
					))}
				<span class="nc-dt-tools-end">
					<details class="nc-dt-columns" ref={menu}>
						<summary class="nc-button nc-button-small">Columns</summary>
						<div class="nc-dt-columns-list">
							{table.columns.map(column => (
								<label key={column.field} class="nc-check">
									<input type="checkbox" checked={shown.includes(column.field)} onChange={() => toggleColumn(column.field)} />
									{column.label}
								</label>
							))}
						</div>
					</details>
					<button type="button" class="nc-button nc-button-small" disabled={rows.length == 0} onClick={exportCsv}>Export page</button>
					<button type="button" class="nc-button nc-button-small" disabled={loading} onClick={() => load().catch(() => undefined)}>{loading ? 'Loading…' : 'Refresh'}</button>
					{canAdd && <button type="button" class="nc-button nc-button-small nc-button-primary" onClick={() => edit(null)}>Add {table.object}</button>}
				</span>
			</div>

			{/* One line for the actions and for what they answered: the table never moves under the pointer. */}
			<div class="nc-dt-actions">
				{picked.length > 0 && <ActionBar count={picked.length} label="Actions on the selected rows" actions={barActions} busy={busy} onClear={() => { picking.forget(); setSelected([]); }} />}
				<p class="nc-dt-notice" role="status" tabIndex={-1} data-focus-home data-state={failure != '' ? 'bad' : notice ? (notice.ok ? 'ok' : 'bad') : ''}>
					{failure != ''
						? <>{failure}. <button type="button" class="nc-linkbutton" onClick={() => load().catch(() => undefined)}>Try again</button></>
						: notice ? notice.message : picked.length == 0 && rows.length > 0 && barActions.length > 0 ? `Select ${plural(table.object)} to act on them` : ''}
				</p>
			</div>

			<div class="nc-dt-scroll" ref={scroller} onScroll={markCut}>
				<table class="nc-dt-table" aria-busy={loading} data-stale={loading && page != null ? '' : undefined}>
					<caption class="nc-sr">{table.title}</caption>
					<thead>
						<tr>
							{(actions.length > 0 || canEdit) && <th scope="col" class="nc-dt-pick"><input type="checkbox" checked={allPicked} disabled={rows.length == 0} aria-label="Select every row on this page" onChange={toggleAll} /></th>}
							{head('id', 'ID', true, false)}
							{columns.map(column => head(column.field, column.label, sortable(column), column.narrow, column.kind))}
							<th scope="col" class="nc-dt-more"><span class="nc-sr">Details</span></th>
						</tr>
					</thead>
					<tbody>
						{/* Before the first page: as many rows as will come, each cell a bar, so the table is its final size from the start. */}
						{page == null && loading && Array.from({ length: query.limit }, (_, i) => (
							<tr key={`wait-${i}`} class="nc-dt-wait" aria-hidden="true">
								{(actions.length > 0 || canEdit) && <td class="nc-dt-pick"><input type="checkbox" disabled tabIndex={-1} /></td>}
								<td><span class="nc-skel" style={{ width: '4ch' }}>&nbsp;</span></td>
								{columns.map((column, at) => <td key={column.field} data-narrow={column.narrow ? '' : undefined}><span class="nc-skel" style={{ width: `${3 + (i * 5 + at * 3) % 7}ch` }}>&nbsp;</span></td>)}
								<td class="nc-dt-more"></td>
							</tr>
						))}
						{rows.map((row, index) => {
							const key = rowKey(row, index);
							const isPicked = selected.includes(key);
							const isOpen = details.includes(key);
							const banned = Number(row.banned) == 1;
							return [
								<tr key={row.id == null ? index : key} data-state={banned ? 'banned' : undefined} data-picked={isPicked ? '' : undefined} onClick={e => pickRow(e, key)} onMouseDown={e => { if (e.shiftKey) e.preventDefault(); }} onContextMenu={e => openMenu(e, row)}>
									{(actions.length > 0 || canEdit) && <td class="nc-dt-pick"><input type="checkbox" checked={isPicked} aria-label={`Select ${table.object} ${text(row.id ?? index + 1)}`} onClick={e => { shift.current = e.shiftKey; }} onChange={() => { toggle(key, shift.current); shift.current = false; }} /></td>}
									<td class="nc-dt-id">
										{row.id == row.event_id && row.id != null ? '' : text(row.id)}
										{banned && <span class="nc-tag" data-tone="danger">banned</span>}
										{Number(row.pendingotc) == 1 && <span class="nc-tag" data-tone="warning" title="Waiting for the one-time code that confirms the registration">pending code</span>}
									</td>
									{columns.map(column => (
										<td key={column.field} data-narrow={column.narrow ? '' : undefined} data-kind={column.kind}>
											<Cell column={column} row={row} objects={objects} onDeleteObject={target => start(deleteObject, [target])} onOpenFile={target => { if (table.id != 'filesData') { openStored(target); return; } setNotice(null); setViewing(target); }} />
										</td>
									))}
									<td class="nc-dt-more">
										{canEdit && <button type="button" class="nc-linkbutton" data-edit={text(row.id)} aria-haspopup="dialog" aria-label={`Edit ${table.object} ${text(row.id)}`} disabled={busy} onClick={() => edit(row)}>Edit</button>}
										<button type="button" class="nc-linkbutton" aria-expanded={isOpen} aria-label={`Details of ${table.object} ${text(row.id ?? row.ip ?? index + 1)}`} onClick={() => setDetails(now => isOpen ? now.filter(item => item != key) : [...now, key])}>{isOpen ? 'Less' : 'More'}</button>
									</td>
								</tr>,
								isOpen && (
									<tr key={`${row.id == null ? index : key}-detail`} class="nc-dt-detail">
										<td colSpan={columns.length + 3}>
											<dl>
												{Object.entries(row).map(([field, value]) => {
													const fact = factOf(table.columns, field, value);
													return <div key={field} data-wide={field == 'latest' ? '' : undefined}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>;
												})}
											</dl>
										</td>
									</tr>
								),
							];
						})}
					</tbody>
				</table>
				{page != null && rows.length == 0 && (
					<p class="nc-dt-empty">
						{filtered ? 'Nothing matches the search and the filters.' : table.empty || `No ${plural(table.object)} yet.`}
						{filtered && <> <button type="button" class="nc-linkbutton" onClick={clear}>Clear them</button></>}
						{!filtered && canAdd && <> <button type="button" class="nc-linkbutton" onClick={() => edit(null)}>Add the first one</button></>}
					</p>
				)}
			</div>

			<div class="nc-dt-foot">
				<p class="nc-dt-range">
					{page == null ? (failure == '' ? <span class="nc-skel" style={{ width: '14ch' }}>&nbsp;</span> : '') : page.total == 0 ? countOf(0, table.object) : `${first.toLocaleString('en')}–${last.toLocaleString('en')} of ${countOf(page.total, table.object)}`}
					{page != null && page.totalNotFiltered > page.total && <span> · {page.totalNotFiltered.toLocaleString('en')} without filters</span>}
					{page != null && Number(page.searched) > 0 && <span> · searched in the newest {Number(page.searched).toLocaleString('en')}</span>}
				</p>
				<label class="nc-dt-size">Rows
					<select class="nc-input nc-select" value={String(query.limit)} onChange={e => setQuery(now => ({ ...now, offset: 0, limit: Number(e.currentTarget.value) }))}>
						{SIZES.map(size => <option key={size} value={String(size)}>{size}</option>)}
					</select>
				</label>
				<nav class="nc-dt-pages" aria-label="Pages">
					<button type="button" class="nc-button nc-button-small" disabled={current <= 1 || loading} onClick={() => goTo(current - 1)}>Previous</button>
					<label>Page
						<input class="nc-input" type="number" min={1} max={pages} value={current} onChange={e => goTo(Number(e.currentTarget.value) || 1)} />
						of {pages.toLocaleString('en')}
					</label>
					<button type="button" class="nc-button nc-button-small" disabled={current >= pages || loading} onClick={() => goTo(current + 1)}>Next</button>
				</nav>
			</div>

			{viewing && page && <FileViewer table={table} categories={categories} rows={rows} query={query} total={page.total} start={viewing} onClose={closeViewer} />}
			{peek && (
				<FileViewer key={rowKey(peek.row, 0)} table={STORED_FILES} categories={categories} rows={[peek.file]} query={{ ...query, offset: 0 }} total={1} start={peek.file} single={left == null}
					said={peek.said} about={table.id == 'reportsData' ? [...new Set(sameFile.map(reportWords))].slice(0, 4).join(' ') : ''}
					steps={left == null ? undefined : { position: `${countOf(left.total, 'report')} left`, last: left.total <= left.rows.length && left.rows.every(row => fileOf(row) == fileOf(peek.row)), onNext: () => { toNextReport(null); } }}
					onDone={table.id == 'reportsData' ? (what, outcome) => { if (what == 'ban' || isNudityReport(peek.row)) toNextReport(outcome); } : undefined}
					cover={table.id == 'bannedData' || /csam/i.test(text(peek.row.report_type_extra))} paused={open != null} onClose={closePeek}
					extra={table.id == 'reportsData' ? actions.filter(action => ['acceptnsfw', 'dismiss'].includes(action.key) || (action.key == 'accept' && !isNudityReport(peek.row))).map(action => ({ key: action.key, label: action.label, danger: action.danger, run: () => start(action.key == 'dismiss' ? dismissFile : action, [peek.row]) })) : []} />
			)}
			{open?.kind == 'ask' && <AskDialog ask={open.ask} categories={categories} busy={busy} error={dialogError} onConfirm={given => run(open.action, open.rows, given)} onCancel={() => { setOpen(null); setDialogError(''); }} />}
			{open?.kind == 'edit' && <EditDialog key={editing} table={table} row={open.row} busy={busy} error={dialogError} onSave={changes => save(open.row, changes)} onCancel={closeEdit} />}
		</div>
	);
};

export { DataTable };
