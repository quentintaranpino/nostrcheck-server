/**
 * Your files (/account/files): pages of 60 from GET /api/v2/account/files,
 * filtered by type and sorted by date or size, as a grid or a list. A file
 * opens in the shared viewer; its link copies in one click. "Select" turns
 * the tiles into checkboxes for hiding, showing or deleting many at once
 * (POST /api/v2/account/files), deletion confirmed once in a dialog.
 * The filter, sort, view and page live in the URL, so a reload or the back
 * button lands on the same page.
 */
import { el, icon } from '../lib/dom.js';
import { fileDate as dateText, fileDim as dimText, fileKind as kind, fileSize as formatSize } from '../lib/file-facts.js';

interface OwnFile { id: number; sha256: string; url: string; type: string; size: number; dim: string; uploaded: number; visibility: number; review: boolean; nsfw: boolean; payment_request: string }
interface Page { total: number; page: number; limit: number; files: OwnFile[] }

const LIMIT = 60;

const initAccountFiles = (): void => {
	const root = document.querySelector<HTMLElement>('[data-account-files]');
	if (!root) return;
	const pubkey = root.dataset.pubkey || '';
	const $ = <T extends Element = HTMLElement>(selector: string): T | null => root.querySelector<T>(selector);
	const items = $('[data-af-items]');
	const state = $('[data-af-state]');
	const pager = $('[data-af-pager]');
	const range = $('[data-af-range]');
	const prev = $<HTMLButtonElement>('[data-af-prev]');
	const next = $<HTMLButtonElement>('[data-af-next]');
	const typeSelect = $<HTMLSelectElement>('[data-af-type]');
	const sortSelect = $<HTMLSelectElement>('[data-af-sort]');
	const selectToggle = $<HTMLButtonElement>('[data-af-select]');
	const selBar = $('[data-af-sel]');
	const selCount = $('[data-af-sel-count]');
	const confirm = $<HTMLDialogElement>('[data-af-confirm]');
	if (!items || !state || !pager || !range || !prev || !next || !typeSelect || !sortSelect || !selectToggle || !selBar || !selCount || !confirm) return;

	// What is on screen, from the URL first.
	const params = new URLSearchParams(location.search);
	const view = { type: params.get('type') || '', sort: params.get('sort') == 'size' ? 'size' : 'date', page: Math.max(0, Number(params.get('page')) || 0), mode: params.get('view') == 'list' ? 'list' : 'grid' };
	typeSelect.value = ['image', 'video', 'audio', 'other'].includes(view.type) ? view.type : '';
	sortSelect.value = view.sort;
	let files: OwnFile[] = [];
	let total = 0;
	let selecting = false;
	const selected = new Set<string>();
	let loadId = 0;

	const writeUrl = (): void => {
		const q = new URLSearchParams();
		if (view.type) q.set('type', view.type);
		if (view.sort != 'date') q.set('sort', view.sort);
		if (view.page) q.set('page', String(view.page));
		if (view.mode != 'grid') q.set('view', view.mode);
		const search = q.toString();
		history.replaceState(null, '', location.pathname + (search ? '?' + search : ''));
	};

	// ── One file, as a tile or a row ───────────────────────────────────
	const thumb = (file: OwnFile, index: number): HTMLButtonElement => {
		const button = el('button', 'nc-af-thumb');
		button.type = 'button';
		button.setAttribute('aria-label', `Open ${kind(file.type)} from ${dateText(file.uploaded)}`);
		if (/^image\//.test(file.type)) {
			const img = el('img');
			img.src = file.url; img.alt = ''; img.loading = 'lazy'; img.decoding = 'async';
			img.addEventListener('error', () => { img.remove(); button.append(el('span', 'nc-file-ext', kind(file.type))); });
			button.append(img);
		} else button.append(el('span', 'nc-file-ext', kind(file.type)));
		button.addEventListener('click', () => { if (selecting) toggle(file); else openViewer(index); });
		return button;
	};

	const badges = (file: OwnFile): HTMLElement => {
		const box = el('span', 'nc-af-badges');
		if (file.visibility != 1) box.append(el('span', 'nc-af-badge', 'Hidden'));
		if (file.review) box.append(Object.assign(el('span', 'nc-af-badge', 'In review'), { title: 'Waiting for moderation: not in public listings yet' }));
		if (file.nsfw) box.append(Object.assign(el('span', 'nc-af-badge', 'Sensitive'), { title: 'Marked sensitive: kept out of public listings, the link still works' }));
		if (file.payment_request) {
			const pay = el('a', 'nc-af-badge', 'Unpaid');
			pay.href = `lightning:${file.payment_request}`;
			pay.title = 'This file has an unpaid invoice. Pay it to keep it.';
			box.append(pay);
		}
		return box;
	};

	const copyButton = (file: OwnFile): HTMLButtonElement => {
		const button = el('button', 'nc-af-copy');
		button.type = 'button';
		button.setAttribute('aria-label', 'Copy link');
		button.title = 'Copy link';
		button.append(icon('copy'));
		button.addEventListener('click', async () => {
			try {
				await navigator.clipboard.writeText(file.url);
				button.setAttribute('data-copied', '');
				button.setAttribute('aria-label', 'Link copied');
				window.setTimeout(() => { button.removeAttribute('data-copied'); button.setAttribute('aria-label', 'Copy link'); }, 1600);
			} catch { button.title = 'Copy blocked by the browser'; }
		});
		return button;
	};

	const checkbox = (file: OwnFile): HTMLInputElement => {
		const box = el('input', 'nc-af-check');
		box.type = 'checkbox';
		box.checked = selected.has(file.sha256);
		box.setAttribute('aria-label', `Select ${kind(file.type)} from ${dateText(file.uploaded)}`);
		box.addEventListener('change', () => toggle(file, box.checked));
		return box;
	};

	const tile = (file: OwnFile, index: number): HTMLLIElement => {
		const li = el('li', 'nc-af-tile');
		li.dataset.sha = file.sha256;
		if (file.visibility != 1) li.dataset.hidden = '';
		li.setAttribute('aria-selected', selected.has(file.sha256) ? 'true' : 'false');
		const media = el('div', 'nc-af-media');
		media.append(thumb(file, index), checkbox(file), badges(file));
		const meta = el('div', 'nc-af-meta');
		const label = el('p', 'nc-af-label');
		label.append(el('b', '', [kind(file.type), dimText(file.dim)].filter(Boolean).join(' · ')), el('span', '', `${formatSize(file.size)} · ${dateText(file.uploaded)}`));
		meta.append(label, copyButton(file));
		li.append(media, meta);
		return li;
	};

	const row = (file: OwnFile, index: number): HTMLTableRowElement => {
		const tr = el('tr');
		tr.dataset.sha = file.sha256;
		tr.setAttribute('aria-selected', selected.has(file.sha256) ? 'true' : 'false');
		const check = el('td', 'nc-af-col-check'); check.append(checkbox(file));
		const preview = el('td'); preview.append(thumb(file, index));
		const what = el('td');
		const label = el('p', 'nc-af-label');
		label.append(el('b', '', [kind(file.type), dimText(file.dim)].filter(Boolean).join(' · ')));
		what.append(label, badges(file));
		const size = el('td', 'nc-af-num', formatSize(file.size));
		const date = el('td', 'nc-af-num nc-af-col-hide', dateText(file.uploaded));
		const act = el('td', 'nc-af-col-act'); act.append(copyButton(file));
		tr.append(check, preview, what, size, date, act);
		return tr;
	};

	const render = (): void => {
		root.toggleAttribute('data-selecting', selecting);
		if (files.length == 0) { items.replaceChildren(); pager.hidden = true; return; }
		if (view.mode == 'list') {
			const table = el('table', 'nc-af-list');
			const head = el('thead');
			head.innerHTML = '<tr><th scope="col" class="nc-af-col-check"><span class="nc-sr">Selected</span></th><th scope="col"><span class="nc-sr">Preview</span></th><th scope="col">File</th><th scope="col">Size</th><th scope="col" class="nc-af-col-hide">Uploaded</th><th scope="col" class="nc-af-col-act"><span class="nc-sr">Link</span></th></tr>';
			const body = el('tbody');
			files.forEach((file, i) => body.append(row(file, i)));
			table.append(head, body);
			items.replaceChildren(table);
		} else {
			const grid = el('ul', 'nc-af-grid');
			files.forEach((file, i) => grid.append(tile(file, i)));
			items.replaceChildren(grid);
		}
		const from = view.page * LIMIT + 1;
		range.textContent = `${from.toLocaleString('en')}–${(from + files.length - 1).toLocaleString('en')} of ${total.toLocaleString('en')}`;
		prev.disabled = view.page == 0;
		next.disabled = from + files.length - 1 >= total;
		pager.hidden = total <= LIMIT;
	};

	// ── Loading ────────────────────────────────────────────────────────
	const load = async (): Promise<void> => {
		const id = ++loadId;
		state.textContent = 'Loading your files…';
		writeUrl();
		try {
			const q = new URLSearchParams({ sort: view.sort, page: String(view.page), limit: String(LIMIT) });
			if (view.type) q.set('type', view.type);
			const response = await fetch(`/api/v2/account/files?${q}`, { credentials: 'include' });
			if (response.status == 401) { location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`; return; }
			const data: Page = await response.json();
			if (id != loadId) return;
			if (!Array.isArray(data.files)) throw new Error('bad answer');
			total = Number(data.total) || 0;
			// Past the end (files deleted meanwhile): back to the last page.
			if (data.files.length == 0 && total > 0 && view.page > 0) { view.page = Math.floor((total - 1) / LIMIT); load(); return; }
			files = data.files;
			state.replaceChildren();
			if (files.length == 0) {
				const empty = el('div', 'nc-af-empty');
				if (view.type) {
					empty.append(el('p', '', `No ${typeSelect.selectedOptions[0]?.textContent?.toLowerCase() || 'files'} here.`));
					const all = el('button', 'nc-button', 'Show all files');
					all.type = 'button';
					all.addEventListener('click', () => { typeSelect.value = ''; view.type = ''; view.page = 0; load(); });
					empty.append(all);
				} else {
					empty.append(el('p', '', 'No files yet. What you upload with this key, here or from a Nostr client, shows up here.'));
					const upload = el('a', 'nc-button nc-button-primary', 'Upload a file');
					upload.href = '/media';
					empty.append(upload);
				}
				state.append(empty);
			}
			render();
		} catch {
			if (id != loadId) return;
			state.replaceChildren(el('span', '', 'Could not load your files. '));
			const retry = el('button', 'nc-linkbutton', 'Try again');
			retry.type = 'button';
			retry.addEventListener('click', load);
			state.append(retry);
		}
	};

	const openViewer = async (index: number): Promise<void> => {
		const { openViewer: open, extOf } = await import('../lib/viewer.js');
		open({ items: () => files.map(f => ({ url: f.url, mime: f.type, ext: extOf(f.url), sha256: f.sha256, size: f.size, dim: f.dim, pubkey, created: f.uploaded, own: true })) }, index);
	};

	// ── Selection ──────────────────────────────────────────────────────
	const updateSelection = (): void => {
		selCount.textContent = `${selected.size.toLocaleString('en')} selected`;
		for (const button of selBar.querySelectorAll<HTMLButtonElement>('[data-af-act]')) button.disabled = selected.size == 0;
		for (const node of items.querySelectorAll<HTMLElement>('[data-sha]')) {
			const on = selected.has(node.dataset.sha || '');
			node.setAttribute('aria-selected', on ? 'true' : 'false');
			const box = node.querySelector<HTMLInputElement>('.nc-af-check');
			if (box) box.checked = on;
		}
	};
	const toggle = (file: OwnFile, on = !selected.has(file.sha256)): void => {
		if (on) selected.add(file.sha256); else selected.delete(file.sha256);
		updateSelection();
	};
	const setSelecting = (on: boolean): void => {
		selecting = on;
		selectToggle.setAttribute('aria-pressed', on ? 'true' : 'false');
		selectToggle.hidden = on;
		selBar.hidden = !on;
		if (!on) selected.clear();
		root.toggleAttribute('data-selecting', on);
		updateSelection();
		if (on) selBar.querySelector<HTMLButtonElement>('[data-af-all]')?.focus();
	};
	selectToggle.addEventListener('click', () => setSelecting(true));
	$('[data-af-done]')?.addEventListener('click', () => { setSelecting(false); selectToggle.focus(); });
	$('[data-af-all]')?.addEventListener('click', () => {
		const all = files.every(f => selected.has(f.sha256));
		for (const f of files) { if (all) selected.delete(f.sha256); else selected.add(f.sha256); }
		updateSelection();
	});
	root.addEventListener('keydown', event => { if (event.key == 'Escape' && selecting && !confirm.open) setSelecting(false); });

	const run = async (action: string): Promise<void> => {
		const ids = [...selected];
		if (ids.length == 0) return;
		const buttons = [...selBar.querySelectorAll<HTMLButtonElement>('button')];
		buttons.forEach(b => { b.disabled = true; });
		const verb = action == 'delete' ? 'Deleting' : action == 'hide' ? 'Hiding' : 'Showing';
		selCount.textContent = `${verb} ${ids.length.toLocaleString('en')}…`;
		let done = 0;
		let stopped = '';
		const failed: string[] = [];
		try {
			// The server takes up to 100 at a time.
			for (let i = 0; i < ids.length; i += 100) {
				const response = await fetch('/api/v2/account/files', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ids: ids.slice(i, i + 100) }) });
				const data = await response.json().catch(() => ({}));
				if (Array.isArray(data.done)) done += data.done.length;
				if (Array.isArray(data.failed)) failed.push(...data.failed.map((f: { id: string }) => f.id));
				if (!Array.isArray(data.done)) throw new Error(data.message || `The server answered ${response.status}`);
			}
		} catch (error) {
			stopped = `Stopped: ${error instanceof Error ? error.message : 'the server did not answer'}. `;
		}
		buttons.forEach(b => { b.disabled = false; });
		selected.clear();
		for (const id of failed) selected.add(id);
		if (action == 'delete' && done) refreshSummary();
		await load();
		if (failed.length == 0 && !stopped) setSelecting(false); else updateSelection();
		// After the reload, which clears the status line.
		const past = action == 'delete' ? 'Deleted' : action == 'hide' ? 'Hid' : 'Showed';
		const message = stopped + `${past} ${done.toLocaleString('en')} ${done == 1 ? 'file' : 'files'}.` + (failed.length ? ` ${failed.length} could not be changed and are still selected.` : '');
		if (files.length) state.textContent = message; else state.prepend(el('p', '', message));
	};
	for (const button of selBar.querySelectorAll<HTMLButtonElement>('[data-af-act]')) {
		button.addEventListener('click', () => {
			const action = button.dataset.afAct || '';
			if (action != 'delete') { run(action); return; }
			const title = $('[data-af-confirm-title]');
			const go = $('[data-af-confirm-go]');
			const n = selected.size;
			if (title) title.textContent = `Delete ${n.toLocaleString('en')} ${n == 1 ? 'file' : 'files'}?`;
			if (go) go.textContent = `Delete ${n.toLocaleString('en')} ${n == 1 ? 'file' : 'files'}`;
			confirm.returnValue = '';
			confirm.showModal();
		});
	}
	confirm.addEventListener('close', () => { if (confirm.returnValue == 'delete') run('delete'); });

	// The count and size in the header, after deleting.
	const refreshSummary = async (): Promise<void> => {
		const summary = $('[data-af-sum]');
		if (!summary) return;
		try {
			const data = await (await fetch('/api/v2/account', { credentials: 'include' })).json();
			const count = Number(data.storage?.files) || 0;
			summary.textContent = `${count.toLocaleString('en')} ${count == 1 ? 'file' : 'files'} · ${formatSize(Number(data.storage?.bytes) || 0)}`;
		} catch { /* the old figures stay until a reload */ }
	};

	// ── Filter, sort, view, pages ──────────────────────────────────────
	typeSelect.addEventListener('change', () => { view.type = typeSelect.value; view.page = 0; selected.clear(); updateSelection(); load(); });
	sortSelect.addEventListener('change', () => { view.sort = sortSelect.value == 'size' ? 'size' : 'date'; view.page = 0; load(); });
	const viewButtons = [...root.querySelectorAll<HTMLButtonElement>('[data-af-view]')];
	const setMode = (mode: string): void => {
		view.mode = mode == 'list' ? 'list' : 'grid';
		for (const b of viewButtons) b.setAttribute('aria-selected', b.dataset.afView == view.mode ? 'true' : 'false');
		writeUrl();
		render();
		updateSelection();
	};
	for (const b of viewButtons) b.addEventListener('click', () => setMode(b.dataset.afView || 'grid'));
	const goTo = (page: number): void => { view.page = page; load().then(() => root.querySelector('.nc-af-bar')?.scrollIntoView({ block: 'start' })); };
	prev.addEventListener('click', () => goTo(Math.max(0, view.page - 1)));
	next.addEventListener('click', () => goTo(view.page + 1));

	setMode(view.mode);
	load();
};

export { initAccountFiles };
