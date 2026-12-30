/**
 * Site search palette: Ctrl/Cmd+K, "/" or the search icon. Asks
 * /api/v2/search (users, public media, notes) and shows it in a native <dialog>.
 *  - people go to their profile,
 *  - files open in the shared media viewer,
 *  - notes open in the shared note viewer (lib/note-viewer.ts).
 * Arrow keys move through the results, Enter opens, Esc closes.
 */
import { waiting } from './skeleton.js';
import { robotNode } from './dom.js';
import { askToLeave } from './leave-guard.js';
import { openViewer, extOf } from './viewer.js';
import type { ViewerItem } from './viewer.js';

interface SearchUser { username: string; domain: string; hex: string }
interface SearchMedia { filename: string; hash: string; mimetype: string; dimensions: string; pubkey: string; url: string; filesize?: number; created?: number }
interface SearchEvent { event_id: string; pubkey: string; created_at: number; content: string }
interface SearchResult { users?: SearchUser[]; media?: SearchMedia[]; events?: SearchEvent[] }

const el = <K extends keyof HTMLElementTagNameMap>(name: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
	const node = document.createElement(name);
	if (className) node.className = className;
	if (text) node.textContent = text;
	return node;
};

let dialog: HTMLDialogElement | null = null;
let input: HTMLInputElement;
let results: HTMLElement;
let footer: HTMLAnchorElement;
let aborter: AbortController | null = null;
let timer = 0;
let lastQuery = '';
// What the rows of the current results point at, read by the one click handler.
let currentMedia: ViewerItem[] = [];
let currentEvents: SearchEvent[] = [];

const options = (): HTMLElement[] => [...results.querySelectorAll<HTMLElement>('[data-option]')];

const setActive = (index: number): void => {
	const list = options();
	if (list.length == 0) return;
	const target = (index + list.length) % list.length;
	list.forEach((option, i) => option.setAttribute('aria-selected', i == target ? 'true' : 'false'));
	list[target].scrollIntoView({ block: 'nearest' });
	input.setAttribute('aria-activedescendant', list[target].id);
};

const activeIndex = (): number => options().findIndex(option => option.getAttribute('aria-selected') == 'true');

const section = (title: string): HTMLElement => {
	const group = el('div', 'nc-pal-group');
	group.setAttribute('role', 'group');
	group.setAttribute('aria-label', title);
	group.append(el('p', 'nc-pal-group-title', title));
	return group;
};

const option = (id: string, className = 'nc-pal-option'): HTMLElement => {
	const node = el('div', className);
	node.id = id;
	node.setAttribute('role', 'option');
	node.setAttribute('aria-selected', 'false');
	node.dataset.option = '';
	return node;
};

// Notes open in the shared note viewer, over the palette; the arrow keys
// there walk the notes of this search.
const openNoteAt = async (index: number): Promise<void> => {
	const { openNote } = await import('./note-viewer.js');
	openNote(currentEvents.map(n => ({ ...n, kind: 1 })), index);
};

const render = (q: string, data: SearchResult): void => {
	results.replaceChildren();
	currentMedia = [];
	currentEvents = [];
	const users = data.users || [], media = data.media || [], events = data.events || [];

	if (users.length + media.length + events.length == 0) {
		results.append(el('p', 'nc-pal-empty', `Nothing found for “${q}”.`));
		return;
	}

	if (users.length) {
		const group = section('People');
		users.forEach((user, i) => {
			const row = option(`pal-u-${i}`);
			row.dataset.href = `/u/${user.hex}`;
			const avatar = el('span', 'nc-pal-avatar');
			avatar.append(robotNode(user.hex || user.username));
			row.append(avatar);
			const text = el('span', 'nc-pal-text');
			text.append(el('span', 'nc-pal-title', user.username), el('span', 'nc-pal-sub', `${user.username}@${user.domain}`));
			row.append(text);
			group.append(row);
		});
		results.append(group);
	}

	if (media.length) {
		const group = section('Files');
		const items: ViewerItem[] = media.map(file => ({
			url: file.url, mime: file.mimetype || '', ext: extOf(file.url), sha256: file.hash || '',
			size: Number(file.filesize) || 0, dim: file.dimensions || '', pubkey: file.pubkey || '', created: Number(file.created) || 0,
		}));
		media.forEach((file, i) => {
			const row = option(`pal-m-${i}`);
			row.dataset.media = String(i);
			const thumb = el('span', 'nc-pal-thumb');
			if ((file.mimetype || '').startsWith('image/')) {
				const img = el('img');
				img.alt = '';
				img.loading = 'lazy';
				img.src = file.url + (file.url.includes('?') ? '&' : '?') + 'w=200';
				img.addEventListener('error', () => img.remove(), { once: true });
				thumb.append(img);
			} else {
				thumb.textContent = (items[i].ext || 'file').toUpperCase();
			}
			const text = el('span', 'nc-pal-text');
			text.append(el('span', 'nc-pal-title', file.filename), el('span', 'nc-pal-sub', file.mimetype || ''));
			row.append(thumb, text);
			group.append(row);
		});
		currentMedia = items;
		results.append(group);
	}

	if (events.length) {
		const group = section('Notes');
		events.forEach((note, i) => {
			const row = option(`pal-e-${i}`);
			row.dataset.note = String(i);
			row.append(el('span', 'nc-pal-thumb nc-pal-thumb-note', '“'));
			const text = el('span', 'nc-pal-text');
			text.append(el('span', 'nc-pal-title', (note.content || '').replace(/\s+/g, ' ').slice(0, 90)), el('span', 'nc-pal-sub nc-mono', note.pubkey.slice(0, 12) + '…'));
			row.append(text);
			group.append(row);
		});
		currentEvents = events;
		results.append(group);
	}

	setActive(0);
};

const run = async (q: string): Promise<void> => {
	aborter?.abort();
	aborter = new AbortController();
	results.dataset.state = 'loading';
	// With results on screen they stay, dimmed: only an empty list gets the grey rows.
	let arrived = (): void => undefined;
	if (!results.querySelector('[data-option]')) {
		results.replaceChildren();
		arrived = waiting(results, 'result', 5);
	}
	try {
		const response = await fetch(`/api/v2/search?q=${encodeURIComponent(q)}`, { signal: aborter.signal });
		const data = await response.json() as SearchResult;
		if (q != input.value.trim()) return;
		arrived();
		render(q, data);
	} catch (error) {
		if ((error as Error).name == 'AbortError') return;
		results.replaceChildren(el('p', 'nc-pal-empty', 'The search failed. Try again in a moment.'));
	} finally {
		arrived();
		delete results.dataset.state;
	}
};

const onInput = (): void => {
	const q = input.value.trim();
	footer.href = '/directory' + (q ? `?q=${encodeURIComponent(q)}` : '');
	footer.textContent = q ? `Search the directory for “${q}”` : 'Browse the directory';
	clearTimeout(timer);
	if (q.length < 2) {
		results.replaceChildren(el('p', 'nc-pal-empty', 'Type at least two characters: a username, a file name or words from a note.'));
		lastQuery = q;
		return;
	}
	if (q == lastQuery) return;
	lastQuery = q;
	timer = window.setTimeout(() => run(q), 250);
};

const build = (): void => {
	dialog = el('dialog', 'nc-pal');
	dialog.setAttribute('aria-label', 'Search');
	const field = el('div', 'nc-pal-field');
	input = el('input');
	input.type = 'search';
	input.placeholder = 'Search people, files and notes';
	input.autocomplete = 'off';
	input.spellcheck = false;
	input.maxLength = 64;
	input.setAttribute('role', 'combobox');
	input.setAttribute('aria-expanded', 'true');
	input.setAttribute('aria-controls', 'pal-results');
	const hint = el('kbd', 'nc-pal-esc', 'Esc');
	const close = el('button', 'nc-pal-close', 'Close');
	close.type = 'button';
	close.addEventListener('click', () => dialog?.close());
	field.append(input, hint, close);
	results = el('div', 'nc-pal-results');
	results.id = 'pal-results';
	results.setAttribute('role', 'listbox');
	footer = el('a', 'nc-pal-footer', 'Browse the directory');
	footer.href = '/directory';
	// The search link goes there too, unless the site has no directory.
	footer.hidden = !document.querySelector('[data-search][href="/directory"], [data-search-tab][href="/directory"]');
	dialog.append(field, results, footer);
	document.body.append(dialog);

	input.addEventListener('input', onInput);
	input.addEventListener('keydown', event => {
		if (event.key == 'ArrowDown') { event.preventDefault(); setActive(activeIndex() + 1); }
		if (event.key == 'ArrowUp') { event.preventDefault(); setActive(activeIndex() - 1); }
		if (event.key == 'Enter') {
			event.preventDefault();
			const current = options()[activeIndex()];
			if (current) current.click();
			else if (input.value.trim() && !footer.hidden) footer.click();
		}
	});
	dialog.addEventListener('click', event => { if (event.target == dialog) dialog?.close(); });

	// One handler for every result row: person, file or note.
	results.addEventListener('click', event => {
		const row = (event.target as Element).closest<HTMLElement>('[data-option]');
		if (!row) return;
		if (row.dataset.href) { const to = row.dataset.href; askToLeave().then(yes => { if (yes) location.href = to; }); return; }
		if (row.dataset.media != undefined) {
			dialog?.close();
			openViewer({ items: () => currentMedia }, Number(row.dataset.media));
			return;
		}
		if (row.dataset.note != undefined) openNoteAt(Number(row.dataset.note));
	});
};

/**
 * Opens the palette, optionally with a query already typed.
 */
const openSearch = (q = ''): void => {
	if (!dialog) build();
	input.value = q;
	lastQuery = '';
	onInput();
	if (!dialog!.open) dialog!.showModal();
	input.focus();
	input.select();
};

export { openSearch };
