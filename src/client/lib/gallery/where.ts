/**
 * Where a long gallery is: the day of the files on screen, and the way back to the top.
 * A small bar at the foot of the screen, once there is some way to go back.
 */
import { el } from '../dom.js';
import { reducedMotion } from '../thumb.js';

const DAY = 86400000;

/** "Today", "Yesterday", "6 December", and the year when it is another one. */
const dayOf = (seconds: number, now: Date = new Date()): string => {
	if (!seconds) return '';
	const date = new Date(seconds * 1000);
	const start = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
	const days = Math.round((start(now) - start(date)) / DAY);
	if (days <= 0) return 'Today';
	if (days == 1) return 'Yesterday';
	return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', ...(date.getFullYear() == now.getFullYear() ? {} : { year: 'numeric' }) });
};

/**
 * @param root - The gallery: the bar stays inside it.
 * @param list - Takes the focus on the way up.
 */
const createWhere = (root: HTMLElement, list: HTMLElement): (seconds: number, screens: number) => void => {
	const bar = el('div', 'nc-gal-where');
	const day = el('span', 'nc-gal-day');
	const up = el('button', 'nc-gal-up', 'Back to top');
	up.type = 'button';
	bar.append(day, up);
	bar.inert = true;
	root.append(bar);
	let far = 0;
	up.addEventListener('click', () => {
		list.focus({ preventScroll: true });
		// From far away the trip would only be a blur.
		window.scrollTo({ top: 0, behavior: far > 4 || reducedMotion() ? 'instant' : 'smooth' });
	});
	return (seconds, screens) => {
		far = screens;
		const label = dayOf(seconds);
		if (day.textContent != label) day.textContent = label;
		const show = screens > 0.75;
		if (show == bar.inert) { bar.inert = !show; bar.classList.toggle('is-on', show); }
	};
};

export { createWhere, dayOf };
