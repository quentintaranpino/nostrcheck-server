import { useEffect, useRef, useState } from 'preact/hooks';
import { getJson, postJson } from '../../lib/dash-api.js';
import { countOf, moduleDataUrl, plural, rowsToCsv, text } from '../../lib/dash-format.js';
import type { Row, TableQuery } from '../../lib/dash-format.js';
import { pollVisible } from '../../lib/poll.js';
import type { DashColumn, DashFilter, DashTable } from '../../../lib/frontend/dashboard.js';
import { actionsFor, named } from './actions.js';
import type { ActionSpec, Ask, Given } from './actions.js';
import { AskDialog } from './AskDialog.js';
import type { Category } from './AskDialog.js';
import { Cell } from './Cell.js';
import { EditDialog } from './EditDialog.js';
import { FileViewer } from './FileViewer.js';
import { Trend } from './Trend.js';

type DataTableProps = { table: DashTable; categories: Category[] };
type Page = { rows: Row[]; total: number; totalNotFiltered: number };
type Notice = { ok: boolean; message: string };
type Open =
	| { kind: 'ask'; action: ActionSpec; rows: Row[]; ask: Ask }
	| { kind: 'edit'; row: Row | null }
	| null;

const SIZES = [25, 50, 100];
const API = '/api/v2/admin';

const keyOf = (row: Row, index: number): string => row.id != null ? text(row.id) : `row-${index}`;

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
const DataTable = ({ table, categories }: DataTableProps) => {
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
	const [busy, setBusy] = useState(false);
	const [dialogError, setDialogError] = useState('');
	const [notice, setNotice] = useState<Notice | null>(null);
	const [objects, setObjects] = useState<Record<string, boolean> | null>(null);
	const root = useRef<HTMLDivElement>(null);
	const menu = useRef<HTMLDetailsElement>(null);
	const request = useRef(0);
	const live = useRef({ query, open, viewing });
	live.current = { query, open, viewing };

	const actions = actionsFor(table.actions);
	const canAdd = table.actions.includes('add');
	const canEdit = table.actions.includes('edit');
	const columns = table.columns.filter(column => shown.includes(column.field));
	const rows = page?.rows || [];
	const picked = rows.filter((row, index) => selected.includes(keyOf(row, index)));
	const filtered = query.search != '' || Object.values(query.filters).some(value => value != '');

	const load = async (quiet: boolean = false): Promise<void> => {
		const mine = ++request.current;
		if (!quiet) setLoading(true);
		try {
			const data = await getJson<Page>(moduleDataUrl(table.module, live.current.query));
			if (mine != request.current) return;
			const next = { rows: Array.isArray(data.rows) ? data.rows : [], total: Number(data.total) || 0, totalNotFiltered: Number(data.totalNotFiltered) || 0 };
			setPage(next);
			setFailure('');
			// A selected row that left the page is not selected any more.
			setSelected(current => current.filter(key => next.rows.some((row, index) => keyOf(row, index) == key)));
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
		return pollVisible(root.current, table.poll, async () => { if (live.current.open == null && live.current.viewing == null) await load(true); });
	}, []);

	// A native <details> doesn't close by itself: a click outside or Escape does it.
	useEffect(() => {
		const onClick = (e: MouseEvent): void => {
			if (menu.current?.open && e.target instanceof Node && !menu.current.contains(e.target)) menu.current.open = false;
		};
		const onKey = (e: KeyboardEvent): void => {
			if (e.key != 'Escape' || !menu.current?.open) return;
			menu.current.open = false;
			menu.current.querySelector<HTMLElement>('summary')?.focus();
		};
		document.addEventListener('click', onClick);
		document.addEventListener('keydown', onKey);
		return () => {
			document.removeEventListener('click', onClick);
			document.removeEventListener('keydown', onKey);
		};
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

	const clear = (): void => {
		setSearch('');
		setQuery(current => ({ ...current, offset: 0, search: '', filters: {} }));
	};

	const toggleColumn = (field: string): void => {
		const next = shown.includes(field) ? shown.filter(item => item != field) : [...shown, field];
		setShown(next);
		try { localStorage.setItem(`dash-columns:${table.slug}`, JSON.stringify(next)); } catch { /* not kept */ }
	};

	const toggle = (key: string): void => setSelected(current => current.includes(key) ? current.filter(item => item != key) : [...current, key]);
	const allPicked = rows.length > 0 && picked.length == rows.length;
	const toggleAll = (): void => setSelected(allPicked ? [] : rows.map(keyOf));

	const finish = (outcome: Notice): void => {
		setNotice(outcome);
		setOpen(null);
		setDialogError('');
		load(true).catch(() => undefined);
	};

	const run = async (action: ActionSpec, on: Row[], given: Given): Promise<void> => {
		setBusy(true);
		setDialogError('');
		const outcome = await action.run(on, table, given);
		setBusy(false);
		// A dialog stays open on a failure, with the reason in it.
		if (!outcome.ok && live.current.open != null) {
			setDialogError(outcome.message);
			load(true).catch(() => undefined);
			return;
		}
		finish(outcome);
	};

	const start = (action: ActionSpec, on: Row[]): void => {
		setNotice(null);
		setDialogError('');
		if (action.ask) setOpen({ kind: 'ask', action, rows: on, ask: action.ask(on, table) });
		else run(action, on, { input: '', category: '' });
	};

	const save = async (row: Row | null, changes: Record<string, string | number>): Promise<void> => {
		setBusy(true);
		setDialogError('');
		let failed = '';
		if (row == null) {
			const answer = await postJson(`${API}/insertrecord/`, { table: table.id, row: changes });
			if (!answer.ok) failed = answer.message;
		} else {
			// One field per request, as the endpoint takes them.
			for (const [field, value] of Object.entries(changes)) {
				const answer = await postJson(`${API}/updaterecord/`, { table: table.id, field, value, id: row.id });
				if (!answer.ok) { failed = `${field}: ${answer.message}`; break; }
			}
		}
		setBusy(false);
		if (failed != '') {
			setDialogError(failed);
			load(true).catch(() => undefined);
			return;
		}
		finish({ ok: true, message: row == null ? `The ${table.object} was added.` : `The ${named([row], table)} was saved.` });
	};

	const closeViewer = (): void => {
		const id = text(viewing?.id);
		setViewing(null);
		requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(`[data-file="${id}"]`)?.focus());
		load(true).catch(() => undefined);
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
				<label class="nc-sr" for="dt-search">Search {table.title.toLowerCase()}</label>
				<input class="nc-input nc-dt-search" id="dt-search" type="search" placeholder={`Search ${table.title.toLowerCase()}`} value={search} spellcheck={false} onInput={e => setSearch(e.currentTarget.value)} />
				{table.filters.map(filter => filter.options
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
					{canAdd && <button type="button" class="nc-button nc-button-small nc-button-primary" onClick={() => { setNotice(null); setDialogError(''); setOpen({ kind: 'edit', row: null }); }}>Add {table.object}</button>}
				</span>
			</div>

			{(actions.length > 0 || canEdit) && (
				<div class="nc-dt-actions">
					{picked.length == 0 && <span class="nc-dt-count">{rows.length > 0 ? `Select ${plural(table.object)} to act on them` : ''}</span>}
					{picked.length > 0 && (
						<div class="nc-dt-picked" role="group" aria-label="Actions on the selected rows">
							<span class="nc-dt-count">{picked.length} selected</span>
							{canEdit && <button type="button" class="nc-button nc-button-small" disabled={picked.length != 1 || busy} title={picked.length == 1 ? '' : 'Works on one row at a time'} onClick={() => { setNotice(null); setDialogError(''); setOpen({ kind: 'edit', row: picked[0] }); }}>Edit</button>}
							{actions.map(action => {
								const why = usable(action);
								return <button key={action.key} type="button" class="nc-button nc-button-small" data-tone={action.danger ? 'danger' : undefined} disabled={why != '' || busy} title={why} onClick={() => start(action, picked)}>{action.label}</button>;
							})}
							<button type="button" class="nc-linkbutton" onClick={() => setSelected([])}>Clear selection</button>
						</div>
					)}
				</div>
			)}

			<p class="nc-dash-hint nc-dt-notice" role="status" data-state={failure != '' ? 'bad' : notice ? (notice.ok ? 'ok' : 'bad') : ''}>
				{failure != '' ? `Could not load the rows: ${failure}` : notice ? notice.message : ''}
			</p>

			<div class="nc-dt-scroll">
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
							const key = keyOf(row, index);
							const isPicked = selected.includes(key);
							const isOpen = details.includes(key);
							const banned = Number(row.banned) == 1;
							return [
								<tr key={key} data-state={banned ? 'banned' : undefined} data-picked={isPicked ? '' : undefined}>
									{(actions.length > 0 || canEdit) && <td class="nc-dt-pick"><input type="checkbox" checked={isPicked} aria-label={`Select ${table.object} ${text(row.id ?? index + 1)}`} onChange={() => toggle(key)} /></td>}
									<td class="nc-dt-id">
										{text(row.id)}
										{banned && <span class="nc-tag" data-tone="danger">banned</span>}
										{Number(row.pendingotc) == 1 && <span class="nc-tag" data-tone="warning" title="Waiting for the one-time code that confirms the registration">pending code</span>}
									</td>
									{columns.map(column => (
										<td key={column.field} data-narrow={column.narrow ? '' : undefined} data-kind={column.kind}>
											<Cell column={column} row={row} objects={objects} onDeleteObject={target => start(deleteObject, [target])} onOpenFile={target => { setNotice(null); setViewing(target); }} />
										</td>
									))}
									<td class="nc-dt-more"><button type="button" class="nc-linkbutton" aria-expanded={isOpen} onClick={() => setDetails(now => isOpen ? now.filter(item => item != key) : [...now, key])}>{isOpen ? 'Less' : 'More'}</button></td>
								</tr>,
								isOpen && (
									<tr key={`${key}-detail`} class="nc-dt-detail">
										<td colSpan={columns.length + 3}>
											<dl>
												{Object.entries(row).map(([field, value]) => <div key={field}><dt>{field}</dt><dd>{text(value) == '' ? '—' : text(value)}</dd></div>)}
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
						{filtered ? 'Nothing matches the search and the filters.' : `No ${plural(table.object)} yet.`}
						{filtered && <> <button type="button" class="nc-linkbutton" onClick={clear}>Clear them</button></>}
						{!filtered && canAdd && <> <button type="button" class="nc-linkbutton" onClick={() => setOpen({ kind: 'edit', row: null })}>Add the first one</button></>}
					</p>
				)}
			</div>

			<div class="nc-dt-foot">
				<p class="nc-dt-range">
					{page == null ? (failure == '' ? <span class="nc-skel" style={{ width: '14ch' }}>&nbsp;</span> : '') : page.total == 0 ? countOf(0, table.object) : `${first.toLocaleString('en')}–${last.toLocaleString('en')} of ${countOf(page.total, table.object)}`}
					{page != null && page.totalNotFiltered > page.total && <span> · {page.totalNotFiltered.toLocaleString('en')} without filters</span>}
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

			{table.chart && <Trend module={table.module} chart={table.chart} />}

			{viewing && page && <FileViewer table={table} categories={categories} rows={rows} query={query} total={page.total} start={viewing} onClose={closeViewer} />}
			{open?.kind == 'ask' && <AskDialog ask={open.ask} categories={categories} busy={busy} error={dialogError} onConfirm={given => run(open.action, open.rows, given)} onCancel={() => { setOpen(null); setDialogError(''); }} />}
			{open?.kind == 'edit' && <EditDialog table={table} row={open.row} busy={busy} error={dialogError} onSave={changes => save(open.row, changes)} onCancel={() => { setOpen(null); setDialogError(''); }} />}
		</div>
	);
};

export { DataTable };
