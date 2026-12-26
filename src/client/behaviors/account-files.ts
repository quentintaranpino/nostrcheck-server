/**
 * Your files (/account/files): pages of 60 from GET /api/v2/account/files,
 * found with one search box (words, or the filters it suggests) or the filter
 * panel, sorted by date or size, as a grid or a list. A file
 * opens in the shared viewer; its link copies in one click. One file is
 * hidden, shown or deleted from the viewer or its list row; many at once by
 * selecting them: "Select", a tile's checkbox, a long press on a tile, or a
 * click with Ctrl (one more) or Shift (all up to it)
 * (POST /api/v2/account/files). Every deletion is confirmed in a dialog.
 * The filter, sort and view live in the URL, so a reload or the back button
 * lands on the same list. More files come as it is scrolled.
 */
import { copyButton } from '../lib/copy-button.js';
import { openContextMenu } from '../lib/context-menu.js';
import { audioButton } from '../lib/audio-tile.js';
import { swapAccountSide } from '../lib/account-side.js';
import { el, icon } from '../lib/dom.js';
import { thumbUrl } from '../lib/thumb.js';
import { toast } from '../lib/toast.js';
import { createColumns } from '../lib/columns.js';
import { createPicking } from '../lib/pick.js';
import { playOnHover } from '../lib/hover-video.js';
import { fileDate as dateText, fileDim as dimText, fileKind as kind, fileSize as formatSize } from '../lib/file-facts.js';
import { MB, SHAPES, STATES, TYPES, applyPatch, emptyFilter, filterChips, hasPatch, hasPrefix, isFiltered, isoDay, readFilter, removePatch, suggest, writeFilter } from '../lib/file-search.js';
import type { Facets, Patch, Suggestion } from '../lib/file-search.js';

interface OwnFile { id: number; sha256: string; url: string; type: string; size: number; dim: string; uploaded: number; visibility: number; review: boolean; nsfw: boolean; unpaid: boolean; payment_request: string; tags: string[] }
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
	const moreButton = $<HTMLButtonElement>('[data-af-more]');
	const sortSelect = $<HTMLSelectElement>('[data-af-sort]');
	const box = $('[data-af-box]');
	const query = $<HTMLInputElement>('[data-af-q]');
	const active = $('[data-af-active]');
	const clear = $<HTMLButtonElement>('[data-af-clear]');
	const options = $('[data-af-suggest]');
	const panel = $('[data-af-panel]');
	const panelToggle = $<HTMLButtonElement>('[data-af-filters]');
	const tagDialog = $<HTMLDialogElement>('[data-af-tags]');
	const tagInput = $<HTMLInputElement>('[data-af-tags-input]');
	const selectToggle = $<HTMLButtonElement>('[data-af-select]');
	const selBar = $('[data-af-sel]');
	const selCount = $('[data-af-sel-count]');
	const confirm = $<HTMLDialogElement>('[data-af-confirm]');
	if (!items || !state || !pager || !range || !moreButton || !sortSelect || !box || !query || !active || !clear || !options || !panel || !panelToggle || !tagDialog || !tagInput || !selectToggle || !selBar || !selCount || !confirm) return;

	// What is on screen, from the URL first.
	const params = new URLSearchParams(location.search);
	const sort = [...sortSelect.options].find(o => o.value == params.get('sort'))?.value || 'date';
	const view = { filter: readFilter(params), sort, mode: params.get('view') == 'list' ? 'list' : 'grid' };
	sortSelect.value = view.sort;
	query.value = view.filter.q;
	let files: OwnFile[] = [];
	let total = 0;
	let selecting = false;
	const selected = new Set<string>();
	const picking = createPicking<string>();
	let loadId = 0;
	// Until the first page arrives, the placeholders the server drew stay.
	let loaded = false;

	const writeUrl = (): void => {
		const q = new URLSearchParams();
		writeFilter(view.filter, q);
		if (view.sort != 'date') q.set('sort', view.sort);
		if (view.mode != 'grid') q.set('view', view.mode);
		const search = q.toString();
		history.replaceState(null, '', location.pathname + (search ? '?' + search : ''));
	};

	playOnHover(items, '[data-video]', tile => tile.dataset.video || '');

	// ── One file, as a tile or a row ───────────────────────────────────
	const thumb = (file: OwnFile, index: number): HTMLButtonElement => {
		const button = el('button', 'nc-af-thumb');
		button.type = 'button';
		button.setAttribute('aria-label', `Open ${kind(file.type)} from ${dateText(file.uploaded)}`);
		if (/^(image|video)\//.test(file.type)) {
			const video = /^video/.test(file.type);
			const img = el('img');
			img.src = /svg/.test(file.type) ? file.url : thumbUrl(file.url, view.mode == 'list' ? 48 : 190); img.alt = ''; img.loading = 'lazy'; img.decoding = 'async'; img.draggable = false;
			img.addEventListener('error', () => { img.remove(); button.append(el('span', 'nc-file-ext', kind(file.type))); });
			button.append(img);
			if (video) {
				button.dataset.video = file.url;
				if (view.mode != 'list') button.append(el('span', 'nc-file-kind', 'Video'));
			}
		} else {
			const symbol = /^audio\//.test(file.type) ? 'music' : /^model\/|stl/.test(file.type) ? 'box' : 'file';
			button.append(...(view.mode == 'list' ? [] : [icon(symbol)]), el('span', 'nc-file-ext', kind(file.type)));
		}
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
		// No menu on a touch hold: it selects. The right button has its own (menuOf).
		button.addEventListener('contextmenu', event => { if (touch || held) event.preventDefault(); });
		button.addEventListener('click', event => {
			if (held) { held = false; event.preventDefault(); return; }
			if (event.shiftKey || event.ctrlKey || event.metaKey) { event.preventDefault(); pickMore(file, event.shiftKey); return; }
			if (selecting) toggle(file); else openViewer(index);
		});
		return button;
	};

	const badges = (file: OwnFile): HTMLElement => {
		const box = el('span', 'nc-af-badges');
		if (file.visibility != 1) box.append(el('span', 'nc-af-badge', 'Hidden'));
		if (file.review) box.append(Object.assign(el('span', 'nc-af-badge', 'In review'), { title: 'Waiting for moderation: not in public listings yet' }));
		if (file.nsfw) box.append(Object.assign(el('span', 'nc-af-badge', 'Sensitive'), { title: 'Marked sensitive: kept out of public listings, the link still works' }));
		if (file.unpaid) {
			const pay = el('a', 'nc-af-badge', 'Unpaid');
			pay.href = file.payment_request ? `lightning:${file.payment_request}` : file.url;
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

	const copyLink = (file: OwnFile): HTMLButtonElement => copyButton('Copy link', file.url, 'nc-af-copy');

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
		// The click comes before the change, and only it knows of the Shift key.
		let shift = false;
		box.addEventListener('click', event => { shift = event.shiftKey; });
		// Ticking one is enough to start selecting; no need for "Select" first.
		box.addEventListener('change', () => {
			// Read it first: entering selection repaints every checkbox from the set.
			const on = box.checked;
			if (on && !selecting) setSelecting(true, false);
			if (on && shift) pickMore(file, true);
			else toggle(file, on);
			shift = false;
		});
		return box;
	};

	// The right button over a file: all that can be done to it, without opening it.
	const menuOf = (node: HTMLElement, file: OwnFile, index: number): void => node.addEventListener('contextmenu', event => {
		const hidden = file.visibility != 1;
		openContextMenu(event, 'Actions on this file', [
			{ label: 'Open', run: () => openViewer(index) },
			{ label: 'Open in a new tab', run: () => window.open(file.url, '_blank', 'noopener') },
			{ label: 'Copy link', run: () => navigator.clipboard.writeText(file.url).then(() => toast('Link copied', { tone: 'ok' }), () => toast('The browser did not allow it', { tone: 'bad' })) },
			{ label: 'Tags…', run: async () => {
				const answer = await askTags(1);
				if (!answer) return;
				const problem = await tagOne(file, answer.tags.join(','), answer.action == 'tag');
				if (problem) toast(problem, { tone: 'bad' });
			} },
			{ label: hidden ? 'Show in public listings' : 'Hide from public listings', run: () => { actOne(file, hidden ? 'show' : 'hide'); } },
			{ label: selected.has(file.sha256) ? 'Unselect' : 'Select', run: () => { if (!selecting) setSelecting(true, false); toggle(file); } },
			{ label: 'Delete', danger: true, run: () => { actOne(file, 'delete'); } },
		]);
	});

	const tile = (file: OwnFile, index: number): HTMLLIElement => {
		const li = el('li', 'nc-af-tile');
		li.dataset.sha = file.sha256;
		if (file.visibility != 1) li.dataset.hidden = '';
		li.toggleAttribute('data-picked', selected.has(file.sha256));
		const media = el('div', 'nc-af-media');
		media.append(thumb(file, index), checkbox(file), badges(file));
		if (/^audio\//.test(file.type)) media.append(audioButton(file.url, `Play ${kind(file.type)} from ${dateText(file.uploaded)}`));
		const meta = el('div', 'nc-af-meta');
		const label = el('p', 'nc-af-label');
		label.append(el('b', '', [kind(file.type), dimText(file.dim)].filter(Boolean).join(' · ')), el('span', '', `${formatSize(file.size)} · ${dateText(file.uploaded)}`));
		const tags = tagLine(file);
		if (tags) label.append(tags);
		meta.append(label, copyLink(file));
		li.append(media, meta);
		menuOf(li, file, index);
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
		// Files have no name here: the start of its hash is what tells one from another.
		const hash = el('span', 'nc-af-hash', `${file.sha256.slice(0, 10)}…${file.sha256.slice(-6)}`);
		hash.title = file.sha256;
		label.append(hash);
		const tags = tagLine(file);
		if (tags) label.append(tags);
		what.append(label, badges(file));
		const size = el('td', 'nc-af-num', formatSize(file.size));
		const date = el('td', 'nc-af-num nc-af-col-hide', dateText(file.uploaded));
		const act = el('td', 'nc-af-col-act'); act.append(copyLink(file), ...rowActions(file));
		tr.append(check, preview, what, size, date, act);
		menuOf(tr, file, index);
		return tr;
	};

	const render = (): void => {
		root.toggleAttribute('data-selecting', selecting);
		if (!loaded) return;
		if (files.length == 0) { items.replaceChildren(); pager.hidden = true; return; }
		if (view.mode == 'list') {
			const table = el('table', 'nc-af-list');
			const head = el('thead');
			const sorted = (column: 'size' | 'date'): string => { const now = ({ size: 'size', smallest: 'size', date: 'date', oldest: 'date' } as Record<string, string>)[view.sort]; return now == column ? ` aria-sort="${['smallest', 'oldest'].includes(view.sort) ? 'ascending' : 'descending'}"` : ''; };
			head.innerHTML = `<tr><th scope="col" class="nc-af-col-check"><span class="nc-sr">Selected</span></th><th scope="col"><span class="nc-sr">Preview</span></th><th scope="col">File</th><th scope="col"${sorted('size')}><button type="button" data-by="size">Size</button></th><th scope="col" class="nc-af-col-hide"${sorted('date')}><button type="button" data-by="date">Uploaded</button></th><th scope="col" class="nc-af-col-act"><span class="nc-sr">Actions</span></th></tr>`;
			// The first click puts the biggest or the newest first, the next one turns it round.
			for (const by of head.querySelectorAll<HTMLButtonElement>('[data-by]')) by.addEventListener('click', () => {
				const [down, up] = by.dataset.by == 'size' ? ['size', 'smallest'] : ['date', 'oldest'];
				view.sort = sortSelect.value = view.sort == down ? up : down;
				load().then(() => items.querySelector<HTMLElement>(`[data-by="${by.dataset.by}"]`)?.focus({ preventScroll: true }));
			});
			const body = el('tbody');
			files.forEach((file, i) => body.append(row(file, i)));
			table.append(head, body);
			items.replaceChildren(table);
		} else {
			const grid = el('ul', 'nc-af-grid');
			files.forEach((file, i) => grid.append(tile(file, i)));
			items.replaceChildren(grid);
		}
		showRange();
	};
	const showRange = (): void => {
		const all = files.length >= total;
		range.textContent = all ? `All ${total.toLocaleString('en')} files` : `${files.length.toLocaleString('en')} of ${total.toLocaleString('en')} files`;
		moreButton.hidden = all;
		pager.hidden = total <= LIMIT;
	};

	// ── Loading ────────────────────────────────────────────────────────
	const fetchPage = async (page: number): Promise<Page | null> => {
		const q = new URLSearchParams({ sort: view.sort, page: String(page), limit: String(LIMIT) });
		writeFilter(view.filter, q);
		const response = await fetch(`/api/v2/account/files?${q}`, { credentials: 'include' });
		if (response.status == 401) { location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`; return null; }
		const data: Page = await response.json();
		if (!Array.isArray(data.files)) throw new Error('bad answer');
		return data;
	};
	// The next files, after the ones there. Counted by what is loaded: some may have been deleted.
	let adding = false;
	const more = async (): Promise<boolean> => {
		if (adding || !loaded || files.length >= total) return false;
		adding = true;
		const id = loadId;
		moreButton.disabled = true;
		moreButton.textContent = 'Loading…';
		let added: OwnFile[] = [];
		try {
			const data = await fetchPage(Math.floor(files.length / LIMIT));
			if (!data || id != loadId) return false;
			total = Number(data.total) || 0;
			const have = new Set(files.map(f => f.sha256));
			added = data.files.filter(f => !have.has(f.sha256));
			const from = files.length;
			files = [...files, ...added];
			// Nothing new and still short: the list changed under us, what there is is all.
			if (added.length == 0) total = files.length;
			const list = items.querySelector(view.mode == 'list' ? 'tbody' : '.nc-af-grid');
			added.forEach((file, i) => list?.append(view.mode == 'list' ? row(file, from + i) : tile(file, from + i)));
			showRange();
			updateSelection();
		} catch {
			range.textContent = 'The next files could not be loaded.';
		} finally {
			adding = false;
			moreButton.disabled = false;
			moreButton.textContent = 'Show more';
		}
		return added.length > 0;
	};
	// Asked for by itself before the end is reached, again if what came was short.
	new IntersectionObserver(async entries => {
		if (!entries[0].isIntersecting) return;
		while (await more()) if (pager.getBoundingClientRect().top > window.innerHeight + 800) break;
	}, { rootMargin: '800px' }).observe(pager);
	moreButton.addEventListener('click', () => { more(); });

	/** @param keep - As many files as there were, after a change to some of them. */
	const load = async (keep: boolean = false): Promise<void> => {
		const id = ++loadId;
		state.replaceChildren(el('span', 'nc-sr', 'Loading your files…'));
		// The page before stays, dimmed, until the next one is here.
		items.setAttribute('aria-busy', 'true');
		writeUrl();
		try {
			const pages = keep ? Math.max(1, Math.ceil(files.length / LIMIT)) : 1;
			const got: OwnFile[] = [];
			for (let page = 0; page < pages; page++) {
				const data = await fetchPage(page);
				if (!data || id != loadId) return;
				total = Number(data.total) || 0;
				got.push(...data.files.filter(file => !got.some(known => known.sha256 == file.sha256)));
				if (data.files.length < LIMIT) break;
			}
			files = got;
			loaded = true;
			items.removeAttribute('aria-busy');
			state.replaceChildren();
			if (files.length == 0) {
				const empty = el('div', 'nc-af-empty');
				if (isFiltered(view.filter)) {
					empty.append(el('p', '', 'No files match this search.'));
					const all = el('button', 'nc-button', 'Show all files');
					all.type = 'button';
					all.addEventListener('click', () => { clearSearch(); query.focus(); });
					empty.append(all);
				} else {
					empty.append(el('p', '', 'No files yet. What you upload with this key, here or from a Nostr client, shows up here.'));
					const upload = el('a', 'nc-button nc-button-primary', 'Upload a file');
					upload.href = '/media';
					upload.dataset.uploadOpen = '';
					empty.append(upload);
				}
				state.append(empty);
			} else if (isFiltered(view.filter)) state.textContent = `${total.toLocaleString('en')} ${total == 1 ? 'file matches' : 'files match'}.`;
			render();
		} catch {
			if (id != loadId) return;
			items.removeAttribute('aria-busy');
			if (!loaded) items.replaceChildren();
			state.replaceChildren(el('span', '', 'Could not load your files. '));
			const retry = el('button', 'nc-linkbutton', 'Try again');
			retry.type = 'button';
			retry.addEventListener('click', () => load());
			state.append(retry);
		}
	};

	const openViewer = async (index: number): Promise<void> => {
		const { openViewer: open, extOf } = await import('../lib/viewer.js');
		const find = (sha256: string): OwnFile | undefined => files.find(f => f.sha256 == sha256);
		open({
			items: () => files.map(f => ({ url: f.url, mime: f.type, ext: extOf(f.url), sha256: f.sha256, size: f.size, dim: f.dim, pubkey, created: f.uploaded, own: true, hidden: f.visibility != 1, tags: f.tags })),
			more: () => { more(); },
			exhausted: () => files.length >= total,
			total: () => total,
			setHidden: async (item, hidden) => { const file = find(item.sha256); return file ? actOne(file, hidden ? 'hide' : 'show') : false; },
			remove: async item => { const file = find(item.sha256); return file ? actOne(file, 'delete') : false; },
			setTag: async (item, tag, add) => { const file = find(item.sha256); return file ? tagOne(file, tag, add) : 'This file is no longer in the list.'; },
			knownTags: () => known.map(k => k.tag),
		}, index);
	};

	// ── Tags ───────────────────────────────────────────────────────────
	let known: Facets['tags'] = [];
	let formats: Facets['formats'] = [];
	const loadTags = async (): Promise<void> => {
		try {
			const data = await (await fetch('/api/v2/account/tags', { credentials: 'include' })).json();
			if (!Array.isArray(data.tags)) return;
			known = data.tags;
			formats = Array.isArray(data.formats) ? data.formats : [];
		} catch { return; /* the ones it had stay */ }
		drawPanel();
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
		picking.note(file.sha256, on);
		if (on) selected.add(file.sha256); else selected.delete(file.sha256);
		if (!on && selected.size == 0 && selecting) { setSelecting(false); return; }
		updateSelection();
	};
	// As in a file manager: Ctrl adds or takes one, Shift takes all from the last one picked.
	const pickMore = (file: OwnFile, range: boolean): void => {
		if (!selecting) setSelecting(true, false);
		const added = range ? picking.range(files.map(f => f.sha256), file.sha256) : null;
		if (!added) { toggle(file); return; }
		for (const sha of added) selected.add(sha);
		updateSelection();
	};
	const setSelecting = (on: boolean, focus = true): void => {
		selecting = on;
		selectToggle.setAttribute('aria-pressed', on ? 'true' : 'false');
		selectToggle.hidden = on;
		selBar.hidden = !on;
		if (!on) { selected.clear(); picking.forget(); }
		root.toggleAttribute('data-selecting', on);
		updateSelection();
		if (on && focus) selBar.querySelector<HTMLButtonElement>('[data-af-all]')?.focus();
	};
	selectToggle.addEventListener('click', () => setSelecting(true));
	$('[data-af-done]')?.addEventListener('click', () => { setSelecting(false); selectToggle.focus(); });
	$('[data-af-all]')?.addEventListener('click', () => {
		const all = files.every(f => selected.has(f.sha256));
		picking.forget();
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
		await load(true);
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

	// The count and size in the header and the side menu, after deleting.
	const refreshSummary = async (): Promise<void> => {
		const summary = $('[data-af-sum]');
		if (!summary) return;
		try {
			const response = await fetch(location.pathname, { credentials: 'include' });
			if (!response.ok) return;
			const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
			swapAccountSide(doc);
			summary.textContent = doc.querySelector('[data-af-sum]')?.textContent || summary.textContent;
		} catch { /* the old figures stay until a reload */ }
	};

	// ── Search ─────────────────────────────────────────────────────────
	let typing = 0;
	let shown: Suggestion[] = [];
	let at = -1;
	const search = (): void => {
		window.clearTimeout(typing);
		if (selecting) setSelecting(false);
		drawFilters();
		load();
	};
	const clearSearch = (): void => { view.filter = emptyFilter(); query.value = ''; closeOptions(); search(); };
	const toggleFilter = (patch: Patch): void => { if (hasPatch(view.filter, patch)) removePatch(view.filter, patch); else applyPatch(view.filter, patch); search(); };

	const closeOptions = (): void => { shown = []; at = -1; options.hidden = true; query.setAttribute('aria-expanded', 'false'); query.removeAttribute('aria-activedescendant'); };
	const pick = (suggestion: Suggestion): void => {
		applyPatch(view.filter, suggestion.patch);
		view.filter.q = query.value = '';
		closeOptions();
		search();
		query.focus();
	};
	const point = (to: number): void => {
		at = to;
		[...options.children].forEach((node, i) => node.setAttribute('aria-selected', i == at ? 'true' : 'false'));
		if (at < 0) query.removeAttribute('aria-activedescendant');
		else { query.setAttribute('aria-activedescendant', `af-option-${at}`); options.children[at].scrollIntoView({ block: 'nearest' }); }
	};
	const openOptions = (): void => {
		shown = suggest(query.value, { tags: known, formats }, view.filter);
		if (shown.length == 0) { closeOptions(); return; }
		options.replaceChildren(...shown.map((s, i) => {
			const li = el('li', 'nc-af-option');
			li.id = `af-option-${i}`;
			li.setAttribute('role', 'option');
			li.append(el('span', 'nc-af-option-group', s.group), el('span', 'nc-af-option-label', s.label));
			if (s.note) li.append(el('span', 'nc-af-option-note', s.note));
			// Before the field loses the focus, which closes the list.
			li.addEventListener('mousedown', event => event.preventDefault());
			li.addEventListener('click', () => pick(s));
			return li;
		}));
		options.hidden = false;
		query.setAttribute('aria-expanded', 'true');
		point(-1);
	};
	const searchWords = (): void => {
		// "tag:" and the like are for the suggestions, not words to look for.
		const words = hasPrefix(query.value) ? '' : query.value.trim();
		if (words != view.filter.q) { view.filter.q = words; search(); }
	};
	query.addEventListener('input', () => {
		openOptions();
		window.clearTimeout(typing);
		typing = window.setTimeout(searchWords, 300);
		clear.hidden = !query.value && !isFiltered(view.filter);
	});
	query.addEventListener('focus', () => { if (query.value) openOptions(); });
	query.addEventListener('blur', closeOptions);
	query.addEventListener('keydown', event => {
		if (event.isComposing) return;
		if (event.key == 'ArrowDown' || event.key == 'ArrowUp') {
			if (!shown.length) openOptions();
			if (!shown.length) return;
			event.preventDefault();
			// Round the list, with a stop at the text itself.
			const to = at + (event.key == 'ArrowDown' ? 1 : -1);
			point(to >= shown.length ? -1 : to < -1 ? shown.length - 1 : to);
		} else if (event.key == 'Enter') {
			event.preventDefault();
			// "tag:beach" can only mean a filter, so Enter takes the first one.
			if (at >= 0) pick(shown[at]);
			else if (hasPrefix(query.value) && shown.length) pick(shown[0]);
			else { searchWords(); closeOptions(); }
		} else if (event.key == 'Escape' && shown.length) {
			event.stopPropagation();
			closeOptions();
		} else if (event.key == 'Backspace' && query.value == '') {
			const last = filterChips(view.filter).pop();
			if (last) { removePatch(view.filter, last.patch); search(); }
		}
	});
	box.addEventListener('mousedown', event => { if (!(event.target as Element).closest('button, input')) { event.preventDefault(); query.focus(); } });
	clear.addEventListener('click', () => { clearSearch(); query.focus(); });

	// The filters in force, in the box.
	const drawFilters = (): void => {
		const chips = filterChips(view.filter);
		active.hidden = chips.length == 0;
		active.replaceChildren(...chips.map(chip => {
			const li = el('li', 'nc-af-filter');
			const drop = el('button', 'nc-af-drop');
			drop.type = 'button';
			drop.setAttribute('aria-label', `Remove the filter ${chip.label}`);
			drop.append(icon('x'));
			drop.addEventListener('click', () => { removePatch(view.filter, chip.patch); search(); query.focus(); });
			li.append(el('span', '', chip.label), drop);
			return li;
		}));
		clear.hidden = !isFiltered(view.filter);
		query.placeholder = chips.length ? 'Add another filter' : 'Search tags, formats, dates, sizes…';
		const label = $('[data-af-filters-label]');
		if (label) label.textContent = chips.length ? `Filters (${chips.length})` : 'Filters';
		drawPanel();
	};

	// Every filter at sight, for whoever doesn't know what to type.
	const drawPanel = (): void => {
		if (panel.hidden) return;
		const had = panel.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.key : '';
		const ago = (days: number): string => { const d = new Date(); d.setDate(d.getDate() - days); return isoDay(d); };
		const group = (title: string, chips: { label: string; note?: number; patch: Patch }[], ...more: HTMLElement[]): HTMLElement => {
			const set = el('div', 'nc-af-group');
			set.setAttribute('role', 'group');
			set.setAttribute('aria-label', title);
			const row = el('div', 'nc-af-chips');
			row.append(...chips.map(chip => {
				const button = el('button', 'nc-af-chip', chip.label);
				button.type = 'button';
				button.dataset.key = `${title} ${chip.label}`;
				button.setAttribute('aria-pressed', hasPatch(view.filter, chip.patch) ? 'true' : 'false');
				if (chip.note !== undefined) button.append(el('span', 'nc-af-chip-note', chip.note.toLocaleString('en')));
				button.addEventListener('click', () => toggleFilter(chip.patch));
				return button;
			}), ...more);
			set.append(el('p', 'nc-af-group-title', title), row);
			return set;
		};
		const dayField = (key: 'from' | 'to', text: string): HTMLElement => {
			const label = el('label', 'nc-af-day');
			const input = el('input', 'nc-input');
			input.type = 'date';
			input.value = view.filter[key];
			input.dataset.key = key;
			// On leaving it: while a date is typed every keystroke is a change.
			input.addEventListener('blur', () => { if (input.isConnected && input.value != view.filter[key]) { view.filter[key] = input.value; search(); } });
			input.addEventListener('keydown', event => { if (event.key == 'Enter') input.blur(); });
			label.append(el('span', '', text), input);
			return label;
		};
		panel.replaceChildren(
			group('Tags', [...known.map(k => ({ label: k.tag, note: k.files, patch: { tag: k.tag } })), { label: 'No tags', patch: { is: 'untagged' } }]),
			group('Type', TYPES.map(([type, label]) => ({ label, patch: { type } }))),
			group('Uploaded', [
				{ label: 'Last 7 days', patch: { from: ago(6), to: '' } },
				{ label: 'Last 30 days', patch: { from: ago(29), to: '' } },
				{ label: 'This year', patch: { from: `${new Date().getFullYear()}-01-01`, to: '' } },
			], dayField('from', 'From'), dayField('to', 'To')),
			group('Size', [
				{ label: 'Under 1 MB', patch: { min: '', max: String(MB) } },
				{ label: '1 to 10 MB', patch: { min: String(MB), max: String(10 * MB) } },
				{ label: 'Over 10 MB', patch: { min: String(10 * MB), max: '' } },
			]),
			group('Shape', SHAPES.map(([shape, label]) => ({ label, patch: { shape } }))),
			group('Status', STATES.filter(([is]) => is != 'untagged').map(([is, label]) => ({ label, patch: { is } }))),
		);
		if (had) [...panel.querySelectorAll<HTMLElement>('[data-key]')].find(node => node.dataset.key == had)?.focus();
	};
	panelToggle.addEventListener('click', () => {
		panel.hidden = !panel.hidden;
		panelToggle.setAttribute('aria-expanded', panel.hidden ? 'false' : 'true');
		drawPanel();
	});

	// ── Sort, view, pages ──────────────────────────────────────
	sortSelect.addEventListener('change', () => { view.sort = sortSelect.value; load(); });
	const viewButtons = [...root.querySelectorAll<HTMLButtonElement>('[data-af-view]')];
	const setMode = (mode: string): void => {
		view.mode = mode == 'list' ? 'list' : 'grid';
		for (const b of viewButtons) b.setAttribute('aria-pressed', b.dataset.afView == view.mode ? 'true' : 'false');
		writeUrl();
		render();
		updateSelection();
		if (loaded) showColumns();
	};
	for (const b of viewButtons) b.addEventListener('click', () => setMode(b.dataset.afView || 'grid'));
	const columnBox = $('[data-af-columns]');
	const columns = createColumns('account-files-columns', () => items.querySelector('.nc-af-grid'), () => root);
	const showColumns = (): void => {
		if (!columnBox) return;
		const now = columns.now();
		const output = columnBox.querySelector('output');
		columnBox.hidden = view.mode == 'list' || now == 0;
		if (output) output.innerHTML = `${now} <span>${now == 1 ? 'column' : 'columns'}</span>`;
		for (const b of columnBox.querySelectorAll<HTMLButtonElement>('[data-step]')) b.disabled = (now <= 1 && b.dataset.step == '-1') || (now >= 12 && b.dataset.step == '1');
	};
	for (const b of columnBox?.querySelectorAll<HTMLButtonElement>('[data-step]') || []) b.addEventListener('click', () => { columns.step(Number(b.dataset.step)); showColumns(); });
	window.addEventListener('resize', showColumns);
	columns.apply();

	// Uploaded from the popup over this page.
	document.addEventListener('files-changed', () => { load(); loadTags(); refreshSummary(); });

	setMode(view.mode);
	drawFilters();
	load().then(showColumns);
	loadTags();
};

export { initAccountFiles };
