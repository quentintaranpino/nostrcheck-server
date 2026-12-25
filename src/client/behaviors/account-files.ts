/**
 * Your files (/account/files): pages of 60 from GET /api/v2/account/files,
 * filtered by type or by your own tag and sorted by date or size, as a grid or a list. A file
 * opens in the shared viewer; its link copies in one click. One file is
 * hidden, shown or deleted from the viewer or its list row; many at once by
 * selecting them: "Select", a tile's checkbox, or a long press on a tile
 * (POST /api/v2/account/files). Every deletion is confirmed in a dialog.
 * The filter, sort, view and page live in the URL, so a reload or the back
 * button lands on the same page.
 */
import { el, icon } from '../lib/dom.js';
import { thumbUrl } from '../lib/thumb.js';
import { fileDate as dateText, fileDim as dimText, fileKind as kind, fileSize as formatSize } from '../lib/file-facts.js';

interface OwnFile { id: number; sha256: string; url: string; type: string; size: number; dim: string; uploaded: number; visibility: number; review: boolean; nsfw: boolean; payment_request: string; tags: string[] }
interface Page { total: number; page: number; limit: number; files: OwnFile[] }

const LIMIT = 60;
// A press this long on a tile selects it; shorter is a click that opens it.
const LONG_PRESS = 450;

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
	const tagSelect = $<HTMLSelectElement>('[data-af-tag]');
	const tagDialog = $<HTMLDialogElement>('[data-af-tags]');
	const tagInput = $<HTMLInputElement>('[data-af-tags-input]');
	const selectToggle = $<HTMLButtonElement>('[data-af-select]');
	const selBar = $('[data-af-sel]');
	const selCount = $('[data-af-sel-count]');
	const confirm = $<HTMLDialogElement>('[data-af-confirm]');
	if (!items || !state || !pager || !range || !prev || !next || !typeSelect || !sortSelect || !tagSelect || !tagDialog || !tagInput || !selectToggle || !selBar || !selCount || !confirm) return;

	// What is on screen, from the URL first.
	const params = new URLSearchParams(location.search);
	const view = { type: params.get('type') || '', tag: params.get('tag') || '', sort: params.get('sort') == 'size' ? 'size' : 'date', page: Math.max(0, Number(params.get('page')) || 0), mode: params.get('view') == 'list' ? 'list' : 'grid' };
	typeSelect.value = ['image', 'video', 'audio', 'other'].includes(view.type) ? view.type : '';
	sortSelect.value = view.sort;
	let files: OwnFile[] = [];
	let total = 0;
	let selecting = false;
	const selected = new Set<string>();
	let loadId = 0;
	// Until the first page arrives, the placeholders the server drew stay.
	let loaded = false;

	const writeUrl = (): void => {
		const q = new URLSearchParams();
		if (view.type) q.set('type', view.type);
		if (view.tag) q.set('tag', view.tag);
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
			img.src = /svg/.test(file.type) ? file.url : thumbUrl(file.url, view.mode == 'list' ? 48 : 190); img.alt = ''; img.loading = 'lazy'; img.decoding = 'async'; img.draggable = false;
			img.addEventListener('error', () => { img.remove(); button.append(el('span', 'nc-file-ext', kind(file.type))); });
			button.append(img);
		} else button.append(el('span', 'nc-file-ext', kind(file.type)));
		// Long press selects (and enters selection); moving cancels it, as a
		// scroll does, and the click that follows a long press is swallowed.
		let timer = 0;
		let held = false;
		let touch = false;
		let start = { x: 0, y: 0 };
		const cancel = (): void => { window.clearTimeout(timer); timer = 0; };
		button.addEventListener('pointerdown', event => {
			if (event.button != 0) return;
			held = false;
			touch = event.pointerType != 'mouse';
			start = { x: event.clientX, y: event.clientY };
			cancel();
			timer = window.setTimeout(() => {
				timer = 0;
				held = true;
				if (!selecting) setSelecting(true, false);
				toggle(file, true);
				navigator.vibrate?.(10);
			}, LONG_PRESS);
		});
		button.addEventListener('pointermove', event => { if (timer && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8) cancel(); });
		for (const type of ['pointerup', 'pointercancel', 'pointerleave']) button.addEventListener(type, cancel);
		// No callout menu on a touch hold; right click with a mouse stays.
		button.addEventListener('contextmenu', event => { if (touch || held) event.preventDefault(); });
		button.addEventListener('click', event => {
			if (held) { held = false; event.preventDefault(); return; }
			if (selecting) toggle(file); else openViewer(index);
		});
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

	// Its tags in one line; the whole list is in the viewer.
	const tagLine = (file: OwnFile): HTMLElement | null => {
		if (!file.tags?.length) return null;
		const line = el('span', 'nc-af-tagline', file.tags.join(', '));
		line.title = file.tags.join(', ');
		return line;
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

	// Hide / show and delete for one file, as icon buttons in its list row.
	const rowActions = (file: OwnFile): HTMLButtonElement[] => {
		const hidden = file.visibility != 1;
		const hide = el('button', 'nc-af-copy');
		hide.type = 'button';
		hide.dataset.afRow = 'hide';
		hide.title = hidden ? 'Show in public listings' : 'Hide from public listings';
		hide.setAttribute('aria-label', hide.title);
		hide.append(icon(hidden ? 'eye' : 'eye-off'));
		hide.addEventListener('click', async () => {
			hide.disabled = true;
			if (await actOne(file, hidden ? 'show' : 'hide')) items.querySelector<HTMLButtonElement>(`[data-sha="${file.sha256}"] [data-af-row="hide"]`)?.focus();
			else hide.disabled = false;
		});
		const del = el('button', 'nc-af-copy nc-af-delete');
		del.type = 'button';
		del.title = 'Delete';
		del.setAttribute('aria-label', 'Delete this file');
		del.append(icon('trash'));
		del.addEventListener('click', async () => {
			del.disabled = true;
			if (!(await actOne(file, 'delete'))) del.disabled = false;
		});
		return [hide, del];
	};

	const checkbox = (file: OwnFile): HTMLInputElement => {
		const box = el('input', 'nc-af-check');
		box.type = 'checkbox';
		box.checked = selected.has(file.sha256);
		box.setAttribute('aria-label', `Select ${kind(file.type)} from ${dateText(file.uploaded)}`);
		// Ticking one is enough to start selecting; no need for "Select" first.
		box.addEventListener('change', () => {
			// Read it first: entering selection repaints every checkbox from the set.
			const on = box.checked;
			if (on && !selecting) setSelecting(true, false);
			toggle(file, on);
		});
		return box;
	};

	const tile = (file: OwnFile, index: number): HTMLLIElement => {
		const li = el('li', 'nc-af-tile');
		li.dataset.sha = file.sha256;
		if (file.visibility != 1) li.dataset.hidden = '';
		li.toggleAttribute('data-picked', selected.has(file.sha256));
		const media = el('div', 'nc-af-media');
		media.append(thumb(file, index), checkbox(file), badges(file));
		const meta = el('div', 'nc-af-meta');
		const label = el('p', 'nc-af-label');
		label.append(el('b', '', [kind(file.type), dimText(file.dim)].filter(Boolean).join(' · ')), el('span', '', `${formatSize(file.size)} · ${dateText(file.uploaded)}`));
		const tags = tagLine(file);
		if (tags) label.append(tags);
		meta.append(label, copyButton(file));
		li.append(media, meta);
		return li;
	};

	const row = (file: OwnFile, index: number): HTMLTableRowElement => {
		const tr = el('tr');
		tr.dataset.sha = file.sha256;
		if (file.visibility != 1) tr.dataset.hidden = '';
		tr.toggleAttribute('data-picked', selected.has(file.sha256));
		const check = el('td', 'nc-af-col-check'); check.append(checkbox(file));
		const preview = el('td'); preview.append(thumb(file, index));
		const what = el('td');
		const label = el('p', 'nc-af-label');
		label.append(el('b', '', [kind(file.type), dimText(file.dim)].filter(Boolean).join(' · ')));
		const tags = tagLine(file);
		if (tags) label.append(tags);
		what.append(label, badges(file));
		const size = el('td', 'nc-af-num', formatSize(file.size));
		const date = el('td', 'nc-af-num nc-af-col-hide', dateText(file.uploaded));
		const act = el('td', 'nc-af-col-act'); act.append(copyButton(file), ...rowActions(file));
		tr.append(check, preview, what, size, date, act);
		return tr;
	};

	const render = (): void => {
		root.toggleAttribute('data-selecting', selecting);
		if (!loaded) return;
		if (files.length == 0) { items.replaceChildren(); pager.hidden = true; return; }
		if (view.mode == 'list') {
			const table = el('table', 'nc-af-list');
			const head = el('thead');
			head.innerHTML = '<tr><th scope="col" class="nc-af-col-check"><span class="nc-sr">Selected</span></th><th scope="col"><span class="nc-sr">Preview</span></th><th scope="col">File</th><th scope="col">Size</th><th scope="col" class="nc-af-col-hide">Uploaded</th><th scope="col" class="nc-af-col-act"><span class="nc-sr">Actions</span></th></tr>';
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
			if (view.tag) q.set('tag', view.tag);
			const response = await fetch(`/api/v2/account/files?${q}`, { credentials: 'include' });
			if (response.status == 401) { location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`; return; }
			const data: Page = await response.json();
			if (id != loadId) return;
			if (!Array.isArray(data.files)) throw new Error('bad answer');
			total = Number(data.total) || 0;
			// Past the end (files deleted meanwhile): back to the last page.
			if (data.files.length == 0 && total > 0 && view.page > 0) { view.page = Math.floor((total - 1) / LIMIT); load(); return; }
			files = data.files;
			loaded = true;
			state.replaceChildren();
			if (files.length == 0) {
				const empty = el('div', 'nc-af-empty');
				if (view.type || view.tag) {
					const what = view.type ? typeSelect.selectedOptions[0]?.textContent?.toLowerCase() || 'files' : 'files';
					empty.append(el('p', '', view.tag ? `No ${what} tagged “${view.tag}”.` : `No ${what} here.`));
					const all = el('button', 'nc-button', 'Show all files');
					all.type = 'button';
					all.addEventListener('click', () => { typeSelect.value = ''; tagSelect.value = ''; view.type = ''; view.tag = ''; view.page = 0; load(); });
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
			if (!loaded) items.replaceChildren();
			state.replaceChildren(el('span', '', 'Could not load your files. '));
			const retry = el('button', 'nc-linkbutton', 'Try again');
			retry.type = 'button';
			retry.addEventListener('click', load);
			state.append(retry);
		}
	};

	const openViewer = async (index: number): Promise<void> => {
		const { openViewer: open, extOf } = await import('../lib/viewer.js');
		const find = (sha256: string): OwnFile | undefined => files.find(f => f.sha256 == sha256);
		open({
			items: () => files.map(f => ({ url: f.url, mime: f.type, ext: extOf(f.url), sha256: f.sha256, size: f.size, dim: f.dim, pubkey, created: f.uploaded, own: true, hidden: f.visibility != 1, tags: f.tags })),
			offset: () => view.page * LIMIT,
			total: () => total,
			turn: async delta => {
				const before = files;
				view.page += delta;
				await load();
				if (files != before) return files.length > 0;
				view.page -= delta;
				writeUrl();
				return false;
			},
			setHidden: async (item, hidden) => { const file = find(item.sha256); return file ? actOne(file, hidden ? 'hide' : 'show') : false; },
			remove: async item => { const file = find(item.sha256); return file ? actOne(file, 'delete') : false; },
			setTag: async (item, tag, add) => { const file = find(item.sha256); return file ? tagOne(file, tag, add) : 'This file is no longer in the list.'; },
			knownTags: () => known.map(k => k.tag),
		}, index);
	};

	// ── Tags ───────────────────────────────────────────────────────────
	let known: { tag: string; files: number }[] = [];
	const loadTags = async (): Promise<void> => {
		try {
			const data = await (await fetch('/api/v2/account/tags', { credentials: 'include' })).json();
			if (!Array.isArray(data.tags)) return;
			known = data.tags;
		} catch { return; /* the list stays as it was */ }
		// The one in the URL stays selectable even when its last file is gone.
		const shown = view.tag && !known.some(k => k.tag == view.tag) ? [...known, { tag: view.tag, files: 0 }] : known;
		tagSelect.replaceChildren(new Option('All tags', ''), ...shown.map(k => new Option(`${k.tag} (${k.files.toLocaleString('en')})`, k.tag)));
		tagSelect.value = view.tag;
		tagSelect.hidden = shown.length == 0;
	};
	// One tag on one file, from the viewer. Resolves to what went wrong, or ''.
	const tagOne = async (file: OwnFile, text: string, add: boolean): Promise<string> => {
		try {
			const response = await fetch('/api/v2/account/files', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: add ? 'tag' : 'untag', ids: [file.sha256], tags: text.split(',') }) });
			const data = await response.json().catch(() => ({}));
			if (!Array.isArray(data.done) || !data.done.includes(file.sha256)) return `Not saved: ${data.failed?.[0]?.message || data.message || `the server answered ${response.status}`}.`;
			const changed: string[] = data.tags || [];
			file.tags = add ? [...new Set([...file.tags, ...changed])].sort() : file.tags.filter(tag => !changed.includes(tag));
		} catch { return 'Not saved: the server did not answer.'; }
		render();
		updateSelection();
		loadTags();
		return '';
	};
	// Tags to add to or remove from the selection; null when cancelled.
	const askTags = (n: number): Promise<{ action: string; tags: string[] } | null> => new Promise(resolve => {
		const title = $('[data-af-tags-title]');
		const chips = $('[data-af-tags-known]');
		if (title) title.textContent = `Tag ${n.toLocaleString('en')} ${n == 1 ? 'file' : 'files'}`;
		tagInput.value = '';
		const typed = (): string[] => tagInput.value.split(',').map(t => t.trim()).filter(t => t != '');
		if (chips) {
			chips.hidden = known.length == 0;
			chips.replaceChildren(...known.map(k => {
				const chip = el('button', 'nc-af-chip', k.tag);
				chip.type = 'button';
				chip.addEventListener('click', () => {
					const now = typed();
					tagInput.value = (now.includes(k.tag) ? now.filter(t => t != k.tag) : [...now, k.tag]).join(', ');
					mark();
				});
				return chip;
			}));
		}
		const mark = (): void => { const now = typed(); for (const chip of chips?.querySelectorAll('button') || []) chip.setAttribute('aria-pressed', now.includes(chip.textContent || '') ? 'true' : 'false'); };
		tagInput.oninput = mark;
		mark();
		// Enter adds; without this the first button of the form, Cancel, would take it.
		tagInput.onkeydown = event => { if (event.key == 'Enter') { event.preventDefault(); if (typed().length) tagDialog.close('tag'); } };
		tagDialog.returnValue = '';
		tagDialog.addEventListener('close', () => {
			const action = tagDialog.returnValue;
			resolve(['tag', 'untag'].includes(action) && typed().length ? { action, tags: typed() } : null);
		}, { once: true });
		tagDialog.showModal();
		tagInput.focus();
	});

	// ── Selection ──────────────────────────────────────────────────────
	const updateSelection = (): void => {
		selCount.textContent = `${selected.size.toLocaleString('en')} selected`;
		for (const button of selBar.querySelectorAll<HTMLButtonElement>('[data-af-act]')) button.disabled = selected.size == 0;
		for (const node of items.querySelectorAll<HTMLElement>('[data-sha]')) {
			const on = selected.has(node.dataset.sha || '');
			node.toggleAttribute('data-picked', on);
			const box = node.querySelector<HTMLInputElement>('.nc-af-check');
			if (box) box.checked = on;
		}
	};
	// Unticking the last one leaves selection.
	const toggle = (file: OwnFile, on = !selected.has(file.sha256)): void => {
		if (on) selected.add(file.sha256); else selected.delete(file.sha256);
		if (!on && selected.size == 0 && selecting) { setSelecting(false); return; }
		updateSelection();
	};
	const setSelecting = (on: boolean, focus = true): void => {
		selecting = on;
		selectToggle.setAttribute('aria-pressed', on ? 'true' : 'false');
		selectToggle.hidden = on;
		selBar.hidden = !on;
		if (!on) selected.clear();
		root.toggleAttribute('data-selecting', on);
		updateSelection();
		if (on && focus) selBar.querySelector<HTMLButtonElement>('[data-af-all]')?.focus();
	};
	selectToggle.addEventListener('click', () => setSelecting(true));
	$('[data-af-done]')?.addEventListener('click', () => { setSelecting(false); selectToggle.focus(); });
	$('[data-af-all]')?.addEventListener('click', () => {
		const all = files.every(f => selected.has(f.sha256));
		for (const f of files) { if (all) selected.delete(f.sha256); else selected.add(f.sha256); }
		if (selected.size == 0) { setSelecting(false); selectToggle.focus(); return; }
		updateSelection();
	});
	root.addEventListener('keydown', event => { if (event.key == 'Escape' && selecting && !confirm.open && !tagDialog.open) setSelecting(false); });

	const run = async (action: string, tags: string[] = []): Promise<void> => {
		const ids = [...selected];
		if (ids.length == 0) return;
		const buttons = [...selBar.querySelectorAll<HTMLButtonElement>('button')];
		buttons.forEach(b => { b.disabled = true; });
		const verb = ({ delete: 'Deleting', hide: 'Hiding', show: 'Showing', tag: 'Tagging', untag: 'Removing tags from' } as Record<string, string>)[action];
		selCount.textContent = `${verb} ${ids.length.toLocaleString('en')}…`;
		let done = 0;
		let stopped = '';
		let reason = '';
		const failed: string[] = [];
		try {
			// The server takes up to 100 at a time.
			for (let i = 0; i < ids.length; i += 100) {
				const response = await fetch('/api/v2/account/files', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ids: ids.slice(i, i + 100), ...(tags.length ? { tags } : {}) }) });
				const data = await response.json().catch(() => ({}));
				if (Array.isArray(data.done)) done += data.done.length;
				if (Array.isArray(data.failed)) { failed.push(...data.failed.map((f: { id: string }) => f.id)); reason ||= data.failed[0]?.message || ''; }
				if (!Array.isArray(data.done)) throw new Error(data.message || `The server answered ${response.status}`);
			}
		} catch (error) {
			stopped = `Stopped: ${error instanceof Error ? error.message : 'the server did not answer'}. `;
		}
		buttons.forEach(b => { b.disabled = false; });
		selected.clear();
		for (const id of failed) selected.add(id);
		if (action == 'delete' && done) refreshSummary();
		if (['delete', 'tag', 'untag'].includes(action) && done) loadTags();
		await load();
		if (failed.length == 0 && !stopped) setSelecting(false); else updateSelection();
		// After the reload, which clears the status line.
		const past = ({ delete: 'Deleted', hide: 'Hid', show: 'Showed', tag: 'Tagged', untag: 'Removed tags from' } as Record<string, string>)[action];
		const message = stopped + `${past} ${done.toLocaleString('en')} ${done == 1 ? 'file' : 'files'}.` + (failed.length ? ` ${failed.length} could not be changed and are still selected${reason ? `: ${reason}` : ''}.` : '');
		if (files.length) state.textContent = message; else state.prepend(el('p', '', message));
	};
	for (const button of selBar.querySelectorAll<HTMLButtonElement>('[data-af-act]')) {
		button.addEventListener('click', async () => {
			const action = button.dataset.afAct || '';
			if (action == 'tag') { const answer = await askTags(selected.size); if (answer) run(answer.action, answer.tags); return; }
			if (action != 'delete') { run(action); return; }
			if (await confirmDelete(selected.size)) run('delete');
		});
	}

	// The delete dialog, worded for one file or many. Opens over the viewer too.
	const confirmDelete = (n: number): Promise<boolean> => new Promise(resolve => {
		const title = $('[data-af-confirm-title]');
		const go = $('[data-af-confirm-go]');
		const body = $('[data-af-confirm-body]');
		const count = `${n.toLocaleString('en')} ${n == 1 ? 'file' : 'files'}`;
		if (title) title.textContent = n == 1 ? 'Delete this file?' : `Delete ${count}?`;
		if (go) go.textContent = n == 1 ? 'Delete' : `Delete ${count}`;
		if (body) body.textContent = n == 1
			? 'It is removed from this server for good and its link stops working. Copies on other servers, or already saved by clients, are not affected.'
			: 'They are removed from this server for good and their links stop working. Copies on other servers, or already saved by clients, are not affected.';
		confirm.returnValue = '';
		confirm.addEventListener('close', () => resolve(confirm.returnValue == 'delete'), { once: true });
		confirm.showModal();
	});

	// One file hidden, shown or deleted (viewer, list row), the page updated
	// in place. Resolves to whether the server did it.
	const actOne = async (file: OwnFile, action: 'hide' | 'show' | 'delete'): Promise<boolean> => {
		if (action == 'delete' && !(await confirmDelete(1))) return false;
		try {
			const response = await fetch('/api/v2/account/files', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ids: [file.sha256] }) });
			const data = await response.json().catch(() => ({}));
			if (!Array.isArray(data.done) || !data.done.includes(file.sha256)) throw new Error(data.failed?.[0]?.message || data.message || `The server answered ${response.status}`);
		} catch (error) {
			state.textContent = `Not changed: ${error instanceof Error ? error.message : 'the server did not answer'}.`;
			return false;
		}
		if (action == 'delete') {
			files = files.filter(f => f != file);
			total = Math.max(0, total - 1);
			selected.delete(file.sha256);
			refreshSummary();
			if (file.tags.length) loadTags();
			state.textContent = 'Deleted 1 file.';
			// The page ran out: fetch it again, which also pulls the next page's files in.
			if (files.length == 0) load();
		} else {
			file.visibility = action == 'show' ? 1 : 0;
			state.textContent = action == 'hide' ? 'Hidden from public listings. The link still works.' : 'Shown in public listings again.';
		}
		render();
		updateSelection();
		return true;
	};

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
	tagSelect.addEventListener('change', () => { view.tag = tagSelect.value; view.page = 0; selected.clear(); updateSelection(); load(); });
	sortSelect.addEventListener('change', () => { view.sort = sortSelect.value == 'size' ? 'size' : 'date'; view.page = 0; load(); });
	const viewButtons = [...root.querySelectorAll<HTMLButtonElement>('[data-af-view]')];
	const setMode = (mode: string): void => {
		view.mode = mode == 'list' ? 'list' : 'grid';
		for (const b of viewButtons) b.setAttribute('aria-pressed', b.dataset.afView == view.mode ? 'true' : 'false');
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
	loadTags();
};

export { initAccountFiles };
