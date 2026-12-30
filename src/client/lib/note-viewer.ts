/**
 * The note viewer: one native <dialog> for Nostr notes, shared by the home,
 * the relay feed, the public profile and the search palette. Same shape for every note:
 *   head  - position in the list, previous / next, close;
 *   who   - the author: picture, name, npub, and when it was published;
 *   facts - "Event details", folded: kind, hashtags, event id, author, the
 *           event as JSON. It stays open or closed from one note to the next;
 *   body  - the text, with pictures and videos shown and links live;
 *   act   - the same as on its own page: open it in an app, copy its link, go to it.
 * Its conversation opens here too, and each note of it, with a way back.
 */
import { neventEncode, noteEncode } from 'nostr-tools/nip19';
import { el, iconButton, relative, robotNode } from './dom.js';
import { copyButton } from './copy-button.js';
import { fillMentions, hasMedia, npubOf, renderBody, safe, shortNpub } from './note-body.js';
import { loadProfiles } from './profiles.js';
import { fillThread, loadThread } from './thread.js';

interface NoteItem {
	event_id: string;
	pubkey: string;
	created_at: number;
	content: string;
	kind?: number;
	tags?: string | string[][];
	authorName?: string;
	authorPicture?: string;
	// Nobody looked at it here: its pictures wait for a click.
	ask?: boolean;
}

const KINDS: { [kind: number]: string } = { 1: 'Note', 6: 'Repost', 7: 'Reaction', 20: 'Picture', 1111: 'Comment', 30023: 'Article' };

// Tags arrive as JSON from the server: [name, value, extra] rows.
const tagsOf = (item: NoteItem): string[][] => {
	const raw = typeof item.tags == 'string' ? safe(() => JSON.parse(item.tags as string), []) : item.tags;
	return Array.isArray(raw) ? raw.filter(Array.isArray).map(t => t.map(v => String(v ?? ''))) : [];
};

// ── The dialog, built once ─────────────────────────────────────
let dialog: HTMLDialogElement | null = null;
let position: HTMLElement;
let who: HTMLElement;
let body: HTMLElement;
let above: HTMLElement;
let below: HTMLElement;
let facts: HTMLElement;
let act: HTMLElement;
let prev: HTMLButtonElement;
let next: HTMLButtonElement;
let back: HTMLButtonElement;
let items: NoteItem[] = [];
let viewing = -1;
// Where the notes opened from an answer came from.
let trail: { items: NoteItem[], at: number }[] = [];
// Whether the details are unfolded: kept while stepping and for the next note opened.
let unfolded = false;
// Whether the conversation is open: then also the one of the next note.
let talking = false;

const fact = (label: string, value: string | Node, copyValue = ''): HTMLElement => {
	const row = el('div', 'nc-view-fact');
	const dd = el('dd');
	if (typeof value == 'string') dd.textContent = value || '—';
	else dd.append(value);
	if (copyValue) dd.append(copyButton(`Copy the ${label}`, copyValue, 'nc-view-copy'));
	row.append(el('dt', '', label), dd);
	return row;
};

// `known`: the relays have been asked, so no name means there is none.
const renderWho = (item: NoteItem, name: string, picture: string, known = true): void => {
	const link = el('a', 'nc-view-uploader');
	link.href = `/u/${item.pubkey}`;
	const avatar = el('span', 'nc-view-avatar');
	avatar.append(robotNode(item.pubkey));
	if (picture) {
		const img = el('img');
		img.src = picture; img.alt = ''; img.referrerPolicy = 'no-referrer';
		img.addEventListener('error', () => img.remove());
		avatar.append(img);
	}
	const text = el('span', 'nc-view-uploader-text');
	text.append(name || known ? el('span', 'nc-nv-name', name || 'Unknown author') : el('span', 'nc-nv-name nc-wait', 'Name'), el('span', 'nc-view-npub', shortNpub(item.pubkey)));
	link.append(avatar, text);
	const time = el('time', 'nc-nv-time', item.created_at ? relative(item.created_at) : '');
	if (item.created_at) {
		const date = new Date(item.created_at * 1000);
		time.dateTime = date.toISOString();
		time.title = date.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
	}
	who.replaceChildren(link, time);
};

const show = (index: number): void => {
	if (!dialog) return;
	const item = items[index];
	if (!item) return;
	viewing = index;
	position.textContent = items.length > 1 ? `${index + 1} / ${items.length}` : '';
	prev.disabled = index <= 0;
	next.disabled = index >= items.length - 1;
	prev.hidden = next.hidden = items.length < 2;

	renderWho(item, item.authorName || '', item.authorPicture || '', false);
	if (!item.authorName) {
		let named = false;
		loadProfiles([item.pubkey], (hex, profile) => {
			if (viewing != index || hex != item.pubkey) return;
			named = true;
			renderWho(item, profile.name, profile.picture);
		}).then(() => { if (!named && viewing == index && items[index] == item) renderWho(item, '', ''); });
	}

	const tags = tagsOf(item);
	const text = String(item.content || '').trim();
	const title = item.kind == 30023 ? tags.find(t => t[0] == 'title')?.[1] : '';
	const fill = (media: boolean): void => {
		body.replaceChildren(...(title ? [el('strong', 'nc-nv-title', title)] : []), renderBody(text, media));
		fillMentions(body);
	};
	const waits = item.ask == true && hasMedia(text);
	fill(!waits);
	if (waits) {
		const ask = el('button', 'nc-button nc-nv-ask', 'Show pictures and videos');
		ask.type = 'button';
		ask.addEventListener('click', () => fill(true));
		body.append(ask);
	}
	above.replaceChildren();
	below.replaceChildren();
	(body.parentElement || body).scrollTop = 0;
	if (talking) converse(item); else {
		const open = el('button', 'nc-button', 'See the conversation');
		open.type = 'button';
		open.addEventListener('click', () => { talking = true; converse(item); });
		below.append(open);
	}

	const hashtags = [...new Set(tags.filter(t => t[0] == 't' && t[1]).map(t => '#' + t[1]))];
	const published = item.created_at ? `${new Date(item.created_at * 1000).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })} · ${relative(item.created_at)}` : '';
	const list = el('dl', 'nc-view-facts');
	const more = el('details', 'nc-nv-more');
	more.open = unfolded;
	more.addEventListener('toggle', () => { unfolded = more.open; });
	list.append(fact('Published', published), fact('Kind', item.kind != undefined ? `${KINDS[item.kind] || 'Event'} (${item.kind})` : ''));
	if (hashtags.length) list.append(fact('Hashtags', hashtags.join(' ')));
	const nevent = safe(() => neventEncode({ id: item.event_id, author: item.pubkey }), '');
	const noteId = safe(() => noteEncode(item.event_id), '');
	const npub = npubOf(item.pubkey);
	list.append(fact('Note ID', el('code', 'nc-view-hash', noteId || item.event_id), noteId || item.event_id));
	if (npub) list.append(fact('Author', el('code', 'nc-view-hash', npub), npub));
	const event = { id: item.event_id, pubkey: item.pubkey, created_at: item.created_at, kind: item.kind, tags, content: item.content };
	list.append(fact('Event', 'JSON', JSON.stringify(event, null, 2)));
	more.append(el('summary', '', 'Event details'), list);
	facts.replaceChildren(more);

	const page = `/n/${nevent || noteId || item.event_id}`;
	const app = el('a', 'nc-button nc-button-primary', 'Open in your Nostr app');
	app.href = `nostr:${nevent || noteId}`;
	const copy = copyButton('Copy the link', `${location.origin}/n/${noteId || item.event_id}`, 'nc-button');
	copy.append(el('span', '', 'Copy the link'));
	const open = el('a', 'nc-button', 'Its page');
	open.href = page;
	act.replaceChildren(app, copy, open);
	back.hidden = trail.length == 0;

	if (!dialog.open) dialog.showModal();
};

// The note that `link` goes to, here instead of on its page. If it can't be read, the page says why.
const follow = async (link: HTMLAnchorElement): Promise<void> => {
	const from = items[viewing];
	dialog?.setAttribute('aria-busy', 'true');
	try {
		const response = await fetch(link.href);
		const page = new DOMParser().parseFromString(await response.text(), 'text/html').querySelector<HTMLElement>('[data-note-page]');
		const note: NoteItem = JSON.parse(page?.dataset.event || '');
		// Closed or on another note by now.
		if (items[viewing] != from) return;
		trail.push({ items, at: viewing });
		items = [{ ...note, ask: page?.dataset.ask == '1' }];
		show(0);
		back.focus();
	} catch { if (items[viewing] == from) location.href = link.href; }
	finally { dialog?.removeAttribute('aria-busy'); }
};

// What the note answers goes over it and what answers it under it, as on its page.
const converse = async (item: NoteItem): Promise<void> => {
	const wait = el('p', 'nc-th-note', 'Asking the relays…');
	wait.setAttribute('role', 'status');
	below.replaceChildren(wait);
	const thread = await loadThread(item.event_id);
	if (items[viewing] != item) return;
	if (!thread) { wait.textContent = 'The conversation could not be read. Try again in a moment.'; return; }
	const scroll = body.parentElement as HTMLElement;
	const before = who.getBoundingClientRect().top;
	above.replaceChildren(thread.up);
	below.replaceChildren(thread.down);
	// The end of the note before stays in sight, so it is seen that there is more above.
	scroll.scrollTop += who.getBoundingClientRect().top - before - 72;
	fillThread(above, below);
};

const goBack = (): void => {
	const last = trail.pop();
	if (!last) return;
	items = last.items;
	show(last.at);
};

const step = (delta: number): void => {
	const target = viewing + delta;
	if (target >= 0 && target < items.length) show(target);
};

const build = (): void => {
	dialog = el('dialog', 'nc-nv');
	dialog.setAttribute('aria-label', 'Note');
	const head = el('div', 'nc-nv-head');
	position = el('span', 'nc-view-position');
	prev = iconButton('nc-nv-step', 'Previous note', 'chevron-left');
	next = iconButton('nc-nv-step', 'Next note', 'chevron-right');
	const close = iconButton('nc-view-close', 'Close', 'x');
	const nav = el('div', 'nc-nv-nav');
	back = iconButton('nc-nv-back', 'Back', 'chevron-left', 'Back');
	back.addEventListener('click', goBack);
	nav.append(back, position, prev, next);
	head.append(nav, close);
	who = el('div', 'nc-nv-who');
	body = el('div', 'nc-nv-body');
	facts = el('div', 'nc-nv-facts');
	act = el('div', 'nc-nv-act');
	const scroll = el('div', 'nc-nv-scroll');
	above = el('div', 'nc-nv-above');
	below = el('div', 'nc-nv-below');
	scroll.append(above, who, facts, body, below);
	scroll.addEventListener('click', event => {
		const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('[data-thread-open]') : null;
		if (!link || event.button != 0 || event.ctrlKey || event.metaKey || event.shiftKey) return;
		event.preventDefault();
		follow(link);
	});
	dialog.append(head, scroll, act);
	document.body.append(dialog);

	prev.addEventListener('click', () => step(-1));
	next.addEventListener('click', () => step(1));
	close.addEventListener('click', () => dialog?.close());
	dialog.addEventListener('close', () => { body.replaceChildren(); above.replaceChildren(); below.replaceChildren(); viewing = -1; trail = []; talking = false; });
	dialog.addEventListener('click', event => { if (event.target == dialog) dialog?.close(); });
	dialog.addEventListener('keydown', event => {
		if (event.key == 'ArrowLeft') { event.preventDefault(); step(-1); }
		if (event.key == 'ArrowRight') { event.preventDefault(); step(1); }
	});
};

/**
 * Opens the note viewer on one note of a list.
 */
const openNote = (list: NoteItem[], index: number): void => {
	if (!dialog) build();
	items = list;
	trail = [];
	show(index);
};

export { openNote };
export type { NoteItem };
