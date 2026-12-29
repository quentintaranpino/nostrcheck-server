/**
 * Page of one note (/n/...): its links and mentions go live and its pictures show.
 * With data-ask they wait for a click: nobody looked at that note here.
 */
import { relative } from '../lib/dom.js';
import { fillMentions, hasMedia, renderBody } from '../lib/note-body.js';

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
	const time = page.querySelector<HTMLTimeElement>('[data-note-time]');
	if (time) {
		const date = new Date(time.dateTime);
		time.title = date.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
		time.textContent = relative(date.getTime() / 1000);
	}
};

export { initNote };
