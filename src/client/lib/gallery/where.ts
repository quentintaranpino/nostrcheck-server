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

const clock = (seconds: number): string => `${String(new Date(seconds * 1000).getHours()).padStart(2, '0')}:00`;

/** "Today, 16:00", "Today, 12:00 to 16:00" when it takes several hours, "6 December to Today" when several days. */
const hoursLabel = (newest: number, oldest: number, now: Date = new Date()): string => {
	const [from, to] = [Math.min(newest, oldest), Math.max(newest, oldest)];
	const [first, last] = [dayOf(from, now), dayOf(to, now)];
	if (first != last) return `${first} to ${last}`;
	return `${last}, ${clock(from) == clock(to) ? '' : `${clock(from)} to `}${clock(to)}`;
};

/**
 * @param root - The gallery: the bar stays inside it.
 * @param list - Takes the focus on the way up.
 * @param hours - Says the hour too.
 */
const createWhere = (root: HTMLElement, list: HTMLElement, hours = false): (seconds: number, screens: number) => void => {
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
		const label = hours && seconds ? hoursLabel(seconds, seconds) : dayOf(seconds);
		if (day.textContent != label) day.textContent = label;
		const show = screens > 0.75;
		if (show == bar.inert) { bar.inert = !show; bar.classList.toggle('is-on', show); }
	};
};

export { createWhere, dayOf, hoursLabel };
