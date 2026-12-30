/**
 * The notes of one person, newest first and more on scroll, opening in the shared note viewer
 * (data-note-group). Used by the public profile.
 *
 * Markup, inside the root: [data-nl-list], [data-nl-state], [data-nl-more] (the end of the list) and,
 * to leave the replies out, buttons [data-nl-show="notes|all"] with aria-pressed (components/switcher.css).
 */
import type { NoteItem } from './note-viewer.js';
import { el } from './dom.js';
import { packCards } from './masonry.js';
import { fillMentions, renderBody } from './note-body.js';
import { now, query, type NostrEvent } from './nostr.js';
import { waiting } from './skeleton.js';

const PAGE = 20;
const MAX_MEDIA = 4;
// Pages in a row with nothing but replies before it stops looking for notes.
const MAX_EMPTY = 5;

interface NoteListOptions {
	pubkey: string;
	// This server's relay: it answers at once, so its notes go up first. "" without it.
	own: string;
	// Where else to look.
	relays: () => Promise<string[]>;
	author: () => { authorName: string; authorPicture: string };
}

const isReply = (event: NostrEvent): boolean => event.tags.some(tag => tag[0] == 'e' && tag[3] != 'mention');

const mountNoteList = (root: HTMLElement, { pubkey, own, relays, author }: NoteListOptions): void => {
	const list = root.querySelector<HTMLElement>('[data-nl-list]');
	const state = root.querySelector<HTMLElement>('[data-nl-state]');
	const end = root.querySelector<HTMLElement>('[data-nl-more]');
	if (!list || !state || !end) return;
	const choices = [...root.querySelectorAll<HTMLButtonElement>('[data-nl-show]')];
	let all = choices.length == 0;
	packCards(list, 16);

	const item = (event: NostrEvent): HTMLLIElement => {
		const text = String(event.content || '');
		const li = el('li', 'nc-pf-note');
		li.dataset.noteItem = '';
		const data: NoteItem = { event_id: event.id, pubkey: event.pubkey, created_at: event.created_at, content: text, kind: event.kind, tags: event.tags, ...author() };
		li.dataset.event = JSON.stringify(data);
		const body = el('div', 'nc-pf-note-text');
		body.append(renderBody(text.trim().replace(/\n{3,}/g, '\n\n')));
		const media = body.querySelector('.nc-nv-media');
		if (media) {
			// Here a picture opens the note, like the rest of it, and only the first ones show.
			const all = [...media.children];
			for (const extra of all.slice(MAX_MEDIA)) extra.remove();
			for (const link of media.querySelectorAll('a')) { const box = el('div', link.className); box.append(...link.childNodes); link.replaceWith(box); }
			for (const img of media.querySelectorAll('img')) img.addEventListener('error', () => img.parentElement?.remove());
			for (const video of media.querySelectorAll('video')) video.addEventListener('click', event => event.stopPropagation());
			if (all.length > MAX_MEDIA) media.append(el('span', 'nc-pf-note-more', `+${all.length - MAX_MEDIA}`));
			media.remove();
		}
		if (body.textContent?.trim()) li.append(body);
		if (media) li.append(media);
		fillMentions(li);
		const meta = el('p', 'nc-pf-note-meta');
		const time = el('time', '', new Date(event.created_at * 1000).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }));
		time.dateTime = new Date(event.created_at * 1000).toISOString();
		const open = el('button', 'nc-note-open');
		open.type = 'button';
		open.dataset.noteOpen = '';
		open.setAttribute('aria-label', `Open this note, ${time.textContent}`);
		open.append(time);
		meta.append(open);
		if (isReply(event)) meta.append(el('span', '', 'Reply'));
		li.append(meta);
		return li;
	};

	// In their place by date: other relays have some in between.
	const seen = new Set<string>();
	const place = (events: NostrEvent[]): number => {
		let shown = 0;
		for (const event of events) {
			if (event.pubkey != pubkey || seen.has(event.id)) continue;
			seen.add(event.id);
			const li = item(event);
			li.dataset.at = String(event.created_at);
			li.toggleAttribute('data-reply', isReply(event));
			li.hidden = !all && isReply(event);
			if (!li.hidden) shown++;
			const older = [...list.children].reverse().filter(row => Number((row as HTMLElement).dataset.at) < event.created_at).pop();
			if (older) older.before(li); else list.append(li);
		}
		return shown;
	};

	let until = now() + 60;
	let loading = false;
	let done = false;
	let empty = 0;
	const say = (): void => {
		const some = [...list.children].some(row => !(row as HTMLElement).hidden);
		if (empty >= MAX_EMPTY && !done) state.textContent = some ? 'Before these there are only replies for a while.' : 'Only replies lately.';
		else if (done) state.textContent = some ? 'No more notes.' : seen.size ? 'Only replies here.' : 'No notes found on these relays.';
		else state.textContent = '';
	};
	const more = async (): Promise<void> => {
		if (loading || done || empty >= MAX_EMPTY) return;
		loading = true;
		const arrived = waiting(list, 'note', seen.size ? 1 : 4, { state, text: 'Loading notes from relays…' });
		const filter = { kinds: [1], authors: [pubkey], until, limit: PAGE };
		let shown = 0;
		if (seen.size == 0 && own != '') {
			shown = place(await query([own], filter));
			if (shown > 0) arrived();
		}
		const events = (await query([...new Set([...await relays(), ...(own ? [own] : [])])], filter)).filter(event => event.pubkey == pubkey).slice(0, PAGE);
		arrived();
		shown += place(events);
		if (events.length == 0) done = true; else until = events[events.length - 1].created_at - 1;
		empty = shown > 0 ? 0 : empty + 1;
		loading = false;
		say();
		// Still on screen after a short page: keep going.
		if (end.getBoundingClientRect().top < window.innerHeight + 400 && !root.hidden) more();
	};

	for (const choice of choices) {
		choice.addEventListener('click', () => {
			all = choice.dataset.nlShow == 'all';
			for (const other of choices) other.setAttribute('aria-pressed', String(other == choice));
			for (const row of list.querySelectorAll<HTMLElement>('[data-reply]')) row.hidden = !all;
			empty = 0;
			say();
			if (end.getBoundingClientRect().top < window.innerHeight + 400) more();
		});
	}
	new IntersectionObserver(entries => { if (entries[0].isIntersecting) more(); }, { rootMargin: '800px' }).observe(end);
	more();
};

export { mountNoteList };
