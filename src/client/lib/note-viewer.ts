/**
 * The note viewer: one native <dialog> for Nostr notes, shared by the home,
 * the relay feed and the search palette. Same shape for every note:
 *   head  - position in the list, previous / next, close;
 *   who   - the author: picture, name, npub;
 *   body  - the text, with pictures and videos shown and links live;
 *   facts - published, kind, hashtags, reply, event id;
 *   act   - open in a Nostr client, copy note id, copy author.
 */
import { decode, neventEncode, noteEncode, npubEncode } from 'nostr-tools/nip19';
import { el, icon, iconButton, relative, robotNode } from './dom.js';
import { loadProfiles } from './profiles.js';

interface NoteItem {
	event_id: string;
	pubkey: string;
	created_at: number;
	content: string;
	kind?: number;
	tags?: string | string[][];
	authorName?: string;
	authorPicture?: string;
}

const KINDS: { [kind: number]: string } = { 1: 'Note', 6: 'Repost', 7: 'Reaction', 20: 'Picture', 1111: 'Comment', 30023: 'Article' };
const IMAGE = /\.(?:jpe?g|png|webp|gif|avif)(?:\?\S*)?$/i;
const VIDEO = /\.(?:mp4|webm|mov)(?:\?\S*)?$/i;
const TOKEN = /(https?:\/\/[^\s<>"]+|nostr:(?:npub|nprofile|note|nevent|naddr)1[02-9ac-hj-np-z]+|#[\p{L}\p{N}_]+)/gu;

const safe = <T>(fn: () => T, fallback: T): T => { try { return fn(); } catch { return fallback; } };
const npubOf = (hex: string): string => safe(() => npubEncode(hex), '');
const shortNpub = (hex: string): string => { const n = npubOf(hex); return n ? `${n.slice(0, 12)}…${n.slice(-6)}` : hex.slice(0, 12); };

// Tags arrive as JSON from the server: [name, value, extra] rows.
const tagsOf = (item: NoteItem): string[][] => {
	const raw = typeof item.tags == 'string' ? safe(() => JSON.parse(item.tags as string), []) : item.tags;
	return Array.isArray(raw) ? raw.filter(Array.isArray).map(t => t.map(v => String(v ?? ''))) : [];
};

// The text as nodes: pictures and videos become media, links stay links,
// mentions point at the profile, hashtags are marked. Text is never HTML.
const renderBody = (content: string): DocumentFragment => {
	const out = document.createDocumentFragment();
	const media: HTMLElement[] = [];
	let last = 0;
	for (const match of content.matchAll(TOKEN)) {
		const token = match[0];
		const at = match.index || 0;
		if (at > last) out.append(content.slice(last, at));
		last = at + token.length;
		if (token.startsWith('http')) {
			const url = token.replace(/[),.;:!?]+$/, '');
			last -= token.length - url.length;
			if (IMAGE.test(url)) {
				const link = el('a', 'nc-nv-pic');
				link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer';
				const img = el('img');
				img.src = url; img.alt = ''; img.loading = 'lazy'; img.decoding = 'async'; img.referrerPolicy = 'no-referrer';
				link.append(img);
				media.push(link);
				continue;
			}
			if (VIDEO.test(url)) {
				const video = el('video', 'nc-nv-video');
				video.src = url; video.controls = true; video.preload = 'metadata';
				media.push(video);
				continue;
			}
			const link = el('a', '', url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 60) + (url.length > 68 ? '…' : ''));
			link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer nofollow';
			out.append(link);
			continue;
		}
		if (token.startsWith('nostr:')) {
			const bech = token.slice(6);
			const decoded = safe(() => decode(bech), null);
			const link = el('a', 'nc-nv-mention');
			if (decoded && (decoded.type == 'npub' || decoded.type == 'nprofile')) {
				const hex = decoded.type == 'npub' ? decoded.data : decoded.data.pubkey;
				link.href = `/u/${hex}`;
				link.textContent = '@' + shortNpub(hex);
			} else {
				link.href = `https://njump.me/${bech}`;
				link.target = '_blank'; link.rel = 'noopener noreferrer';
				link.textContent = bech.slice(0, 14) + '…';
			}
			out.append(link);
			continue;
		}
		out.append(el('span', 'nc-nv-tag', token));
	}
	if (last < content.length) out.append(content.slice(last));
	if (media.length) {
		const strip = el('div', 'nc-nv-media');
		strip.append(...media);
		out.append(strip);
	}
	return out;
};

// ── The dialog, built once ─────────────────────────────────────
let dialog: HTMLDialogElement | null = null;
let position: HTMLElement;
let who: HTMLElement;
let body: HTMLElement;
let facts: HTMLElement;
let act: HTMLElement;
let prev: HTMLButtonElement;
let next: HTMLButtonElement;
let items: NoteItem[] = [];
let viewing = -1;

const copyTo = async (button: HTMLButtonElement, text: string): Promise<void> => {
	const label = button.querySelector('span');
	const before = label?.textContent || '';
	try { await navigator.clipboard.writeText(text); if (label) label.textContent = 'Copied'; } catch { if (label) label.textContent = 'Copy failed'; }
	setTimeout(() => { if (label) label.textContent = before; }, 1500);
};

const fact = (label: string, value: string | Node): HTMLElement => {
	const row = el('div', 'nc-view-fact');
	const dd = el('dd');
	if (typeof value == 'string') dd.textContent = value || '—';
	else dd.append(value);
	row.append(el('dt', '', label), dd);
	return row;
};

const renderWho = (item: NoteItem, name: string, picture: string): void => {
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
	text.append(el('span', 'nc-nv-name', name || 'Unknown author'), el('span', 'nc-view-npub', shortNpub(item.pubkey)));
	link.append(avatar, text);
	who.replaceChildren(link);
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

	renderWho(item, item.authorName || '', item.authorPicture || '');
	if (!item.authorName) {
		loadProfiles([item.pubkey], (hex, profile) => {
			if (viewing != index || hex != item.pubkey) return;
			renderWho(item, profile.name, profile.picture);
		});
	}

	body.replaceChildren(renderBody(String(item.content || '').trim()));
	body.scrollTop = 0;

	const tags = tagsOf(item);
	const hashtags = [...new Set(tags.filter(t => t[0] == 't' && t[1]).map(t => '#' + t[1]))];
	const replyTo = tags.find(t => t[0] == 'e' && t[3] == 'reply') || tags.filter(t => t[0] == 'e').pop();
	const published = item.created_at ? `${new Date(item.created_at * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} · ${relative(item.created_at)}` : '';
	const list = el('dl', 'nc-view-facts');
	list.append(fact('Published', published), fact('Kind', item.kind != undefined ? `${KINDS[item.kind] || 'Event'} (${item.kind})` : ''));
	if (hashtags.length) list.append(fact('Hashtags', hashtags.join(' ')));
	if (replyTo && replyTo[1]) {
		const link = el('a', '', 'View the note it answers');
		link.href = `https://njump.me/${safe(() => noteEncode(replyTo[1]), replyTo[1])}`;
		link.target = '_blank'; link.rel = 'noopener noreferrer';
		list.append(fact('In reply to', link));
	}
	list.append(fact('Event ID', el('code', 'nc-view-hash', item.event_id)));
	facts.replaceChildren(list);

	const nevent = safe(() => neventEncode({ id: item.event_id, author: item.pubkey }), '');
	const noteId = safe(() => noteEncode(item.event_id), '');
	const open = el('a', 'nc-button nc-button-primary nc-view-open');
	open.href = `https://njump.me/${nevent || noteId || item.event_id}`;
	open.target = '_blank'; open.rel = 'noopener noreferrer';
	open.append(icon('external'), el('span', '', 'Open in a Nostr client'));
	const quiet = el('div', 'nc-view-quiet');
	if (noteId) {
		const copyId = iconButton('nc-view-action', '', 'copy', 'Copy note ID');
		copyId.addEventListener('click', () => copyTo(copyId, noteId));
		quiet.append(copyId);
	}
	const npub = npubOf(item.pubkey);
	if (npub) {
		const copyAuthor = iconButton('nc-view-action', '', 'link', 'Copy author npub');
		copyAuthor.addEventListener('click', () => copyTo(copyAuthor, npub));
		quiet.append(copyAuthor);
	}
	act.replaceChildren(open, quiet);

	if (!dialog.open) dialog.showModal();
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
	nav.append(position, prev, next);
	head.append(nav, close);
	who = el('div', 'nc-nv-who');
	body = el('div', 'nc-nv-body');
	facts = el('div', 'nc-nv-facts');
	act = el('div', 'nc-nv-act');
	const scroll = el('div', 'nc-nv-scroll');
	scroll.append(body, facts);
	dialog.append(head, who, scroll, act);
	document.body.append(dialog);

	prev.addEventListener('click', () => step(-1));
	next.addEventListener('click', () => step(1));
	close.addEventListener('click', () => dialog?.close());
	dialog.addEventListener('close', () => { body.replaceChildren(); viewing = -1; });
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
	show(index);
};

export { openNote };
export type { NoteItem };
