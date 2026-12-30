/**
 * Page of one note (/n/...): its links and mentions go live and its pictures show.
 * With data-ask they wait for a click: nobody looked at that note here. The server prints the
 * part of its conversation that it has, and the rest comes after.
 */
import { relative } from '../lib/dom.js';
import { fillMentions, hasMedia, renderBody } from '../lib/note-body.js';
import { fillThread, loadThread } from '../lib/thread.js';

const initThread = async (page: HTMLElement): Promise<void> => {
	const up = page.querySelector<HTMLElement>('[data-thread-up]');
	const down = page.querySelector<HTMLElement>('[data-thread-down]');
	const note = page.querySelector<HTMLElement>('#note');
	if (!up || !down || !note) return;
	const wait = down.querySelector<HTMLElement>('[data-thread-wait]');
	if (wait) wait.hidden = false;
	const thread = await loadThread(JSON.parse(page.dataset.event || '{}').event_id);
	if (!thread) { wait?.remove(); return; }
	// Whoever is reading stays where they are, whatever arrives above.
	const before = note.getBoundingClientRect().top;
	const opened = up.querySelector('details')?.open;
	up.replaceWith(thread.up);
	down.replaceWith(thread.down);
	const details = thread.up.querySelector('details');
	if (details && opened) details.open = true;
	if (window.scrollY > 0) window.scrollBy(0, note.getBoundingClientRect().top - before);
	const link = page.querySelector<HTMLElement>('[data-replies-link]');
	const text = link?.querySelector('span');
	if (link && text) {
		link.hidden = thread.replies == 0;
		text.textContent = thread.replies == 1 ? '1 reply' : `${thread.replies} replies`;
	}
	fillThread(thread.up, thread.down);
};

const initNote = (): void => {
	const page = document.querySelector<HTMLElement>('[data-note-page]');
	const body = page?.querySelector<HTMLElement>('[data-note-body]');
	if (!page || !body) return;
	const text = body.textContent || '';
	const show = (media: boolean): void => {
		body.replaceChildren(renderBody(text, media));
		fillMentions(body);
	};
	const ask = page.querySelector<HTMLElement>('[data-note-ask]');
	const waits = page.dataset.ask == '1' && hasMedia(text);
	show(!waits);
	if (ask && waits) {
		ask.hidden = false;
		ask.querySelector('button')?.addEventListener('click', () => { ask.hidden = true; show(true); });
	}
	initThread(page).catch(error => console.error('conversation failed:', error));
	const time = page.querySelector<HTMLTimeElement>('[data-note-time]');
	if (time) {
		const date = new Date(time.dateTime);
		time.title = date.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
		time.textContent = relative(date.getTime() / 1000);
	}
};

export { initNote };
