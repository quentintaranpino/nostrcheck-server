/**
 * What a list shows while its data is on the way: rows in grey with the shape
 * of the real ones, so the page doesn't jump when they arrive.
 *
 *   const done = waiting(list, 'note', 3, { state, text: 'Loading notes…' });
 *   const notes = await read();
 *   done();
 *
 * `state` is the status line of the list: the text goes there for screen
 * readers only. A figure alone uses the class nc-wait, a field or a picture
 * the attribute data-wait (css/components/skeleton.css).
 */
import { el } from './dom.js';

// What each row is made of: the width of its lines, and whether it starts with a picture.
type Shape = 'note' | 'post' | 'relay' | 'row' | 'result' | 'line';
interface Drawing { lines: string[]; dot?: boolean }

const SHAPES: { [key in Shape]: Drawing } = {
	// A note on a profile, without its author.
	note: { lines: ['92%', '64%', '7rem'] },
	// A note in a feed, with the picture of who wrote it.
	post: { lines: ['9rem', '94%', '58%'], dot: true },
	// A card of a relay.
	relay: { lines: ['55%', '35%', '80%'] },
	// A name with a line under it.
	row: { lines: ['13rem', '8rem'] },
	result: { lines: ['11rem', '7rem'], dot: true },
	line: { lines: ['60%'] },
};

const drawing = (shape: Shape, tag: 'li' | 'div', index: number): HTMLElement => {
	const { lines, dot } = SHAPES[shape];
	const row = el(tag, 'nc-sk-row');
	row.dataset.shape = shape;
	row.setAttribute('aria-hidden', 'true');
	if (dot) row.append(el('span', 'nc-skel nc-sk-dot'));
	const text = el('span', 'nc-sk-lines');
	for (const [i, width] of lines.entries()) {
		const line = el('span', 'nc-skel nc-sk-line');
		// Not all the same: a column of equal bars doesn't read as text.
		line.style.width = `calc(${width} * ${1 - ((index + i) % 3) * 0.12})`;
		text.append(line);
	}
	row.append(text);
	return row;
};

/**
 * Puts the grey rows at the end of a list.
 * @param host - The list; its children are <li> when it is an <ul> or an <ol>.
 * @param options - `state`: the status line; `text`: what it says to a screen reader.
 * @returns What takes them out. It can be called more than once.
 */
const waiting = (host: HTMLElement, shape: Shape, count: number, options: { state?: HTMLElement | null, text?: string } = {}): (() => void) => {
	const tag = /^[OU]L$/.test(host.tagName) ? 'li' : 'div';
	const rows = Array.from({ length: count }, (_, i) => drawing(shape, tag, i));
	host.append(...rows);
	host.setAttribute('aria-busy', 'true');
	const said = options.state && options.text ? el('span', 'nc-sr', options.text) : null;
	if (said) options.state?.replaceChildren(said);
	return () => {
		for (const row of rows) row.remove();
		said?.remove();
		host.removeAttribute('aria-busy');
	};
};

export { waiting };
