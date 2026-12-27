/**
 * The files of a gallery, any number of them. Only the ones around the screen are
 * in the page, whatever the length: the wrapper has the height of all of them and
 * every tile is put in its place inside it (layout.ts). How big they are is the CSS's
 * to decide (css/gallery.css), so the same grid fits a whole page or a small panel.
 *
 * Scrolling fast it only draws colours; the pictures are asked for when it slows
 * down, and the ones left behind are cancelled.
 */
import { createTile, dropTile, loadTile } from './tile.js';
import { el } from '../dom.js';
import { beside, firstAt, hourOf, layFiles, ratioOf, viewOf } from './layout.js';
import { hoursLabel } from './where.js';
import type { Kind, Layout } from './layout.js';
import type { GalleryItem } from './source.js';

interface GridOptions {
	kind: Kind;
	// A line above the files of each hour.
	hours: boolean;
	items: () => GalleryItem[];
	// The end is near: more files are needed.
	hungry: () => void;
	// The first file on screen, and how many screens of files are above it.
	seen?: (index: number, screens: number) => void;
}

interface Grid {
	// The list grew.
	refresh: () => void;
	// Scrolls to a file if it is out of sight, and puts the focus on it.
	reveal: (index: number) => void;
}

// Pixels per millisecond: from here on nobody is looking at the pictures.
const FAST = 4;
const SETTLE = 120;

const createGrid = (wrapper: HTMLElement, grid: HTMLElement, { kind, hours, items, hungry, seen }: GridOptions): Grid => {
	const drawn = new Map<number, HTMLElement>();
	let layout: Layout | null = null;
	const ratios: number[] = [];
	const times: number[] = [];
	const lines = new Map<number, HTMLElement>();
	let laid = -1;
	let size = 0;
	let gap = 0;
	let head = 0;
	// The file that takes the Tab key; the arrows walk the rest.
	let active = 0;
	let first = -1;
	let last = -1;
	let queued = false;
	let lastY = window.scrollY;
	let lastAt = 0;
	let settle = 0;

	// Tiles the server drew.
	for (const [index, cell] of [...grid.children].entries()) drawn.set(index, cell as HTMLElement);

	const measure = (): boolean => {
		const style = getComputedStyle(grid);
		if (wrapper.clientWidth <= 0) return false;
		size = parseFloat(style.getPropertyValue('--size')) || 180;
		head = parseFloat(style.getPropertyValue('--head')) || 40;
		gap = parseFloat(style.columnGap) || 0;
		laid = -1;
		return true;
	};

	const place = (cell: HTMLElement, index: number): void => {
		const box = layout?.boxes[index];
		if (!box) return;
		cell.style.width = `${box.w}px`;
		cell.style.height = `${box.h}px`;
		cell.style.transform = `translate(${box.x}px, ${box.y}px)`;
	};

	// Where the files there are go, again only when they or the width change.
	const arrange = (): Layout => {
		const list = items();
		if (!layout || laid != list.length) {
			for (let index = ratios.length; index < list.length; index++) {
				ratios.push(ratioOf(list[index].dim));
				times.push(hourOf(list[index].created));
			}
			ratios.length = times.length = list.length;
			layout = layFiles(ratios, hours ? times : null, { kind, width: wrapper.getBoundingClientRect().width, size, gap, head });
			laid = list.length;
			for (const [index, cell] of drawn) place(cell, index);
		}
		return layout;
	};

	// The lines around the screen: each one says when its files are from.
	const drawLines = (from: number, to: number): void => {
		const list = items();
		const { heads } = arrange();
		const first = firstAt(heads, from);
		const last = firstAt(heads, to);
		for (const [index, line] of lines) if (index < first || index >= last) { line.remove(); lines.delete(index); }
		for (let index = first; index < last; index++) {
			let line = lines.get(index);
			if (!line) {
				lines.set(index, line = el('h2', 'nc-gal-hours'));
				wrapper.append(line);
			}
			const text = hoursLabel(list[heads[index].from].created, list[heads[index].to - 1].created);
			if (line.textContent != text) line.textContent = text;
			line.style.transform = `translateY(${heads[index].y}px)`;
		}
	};

	const linkAt = (index: number): HTMLAnchorElement | null => drawn.get(index)?.querySelector('a') || null;

	const setActive = (index: number): void => {
		const before = linkAt(active);
		if (before) before.tabIndex = -1;
		active = index;
		const now = linkAt(index);
		if (now) now.tabIndex = 0;
	};

	const draw = (fast: boolean): void => {
		if (!size) return;
		const list = items();
		const laidOut = arrange();
		const { boxes, height: all } = laidOut;
		const top = wrapper.getBoundingClientRect().top;
		const view = viewOf(laidOut, top, window.innerHeight);

		const height = `${all}px`;
		if (wrapper.style.height != height) wrapper.style.height = height;

		if (hours) drawLines(-top - window.innerHeight, -top + window.innerHeight * 2);

		if (view.from != first || view.to != last) {
			let refocus = false;
			for (const [index, cell] of drawn) {
				if (index >= view.from && index < view.to) continue;
				if (cell.contains(document.activeElement)) refocus = true;
				dropTile(cell);
				drawn.delete(index);
			}
			// Tiles still in range stay as they are: their pictures don't load twice.
			const kept = drawn.size ? Math.min(...drawn.keys()) : Infinity;
			const before = document.createDocumentFragment();
			const after = document.createDocumentFragment();
			for (let index = view.from; index < view.to; index++) {
				if (drawn.has(index)) continue;
				const cell = createTile(list[index]);
				drawn.set(index, cell);
				place(cell, index);
				(index < kept ? before : after).append(cell);
			}
			grid.prepend(before);
			grid.append(after);
			for (const [index, cell] of drawn) {
				const link = cell.querySelector('a');
				if (!link || link.dataset.index == String(index)) continue;
				link.dataset.index = String(index);
				link.tabIndex = index == active ? 0 : -1;
				cell.setAttribute('aria-setsize', '-1');
				cell.setAttribute('aria-posinset', String(index + 1));
			}
			// The tab stop is always one that is there.
			if (!drawn.has(active) && view.to > view.from) setActive(view.seenFrom);
			first = view.from;
			last = view.to;
			if (refocus) grid.focus({ preventScroll: true });
		}

		if (!fast) {
			for (const [index, cell] of drawn) {
				// Cropped, its picture is higher than the tile.
				const { w, h } = boxes[index];
				loadTile(cell, list[index], Math.max(h, w / ratios[index]), index >= view.seenFrom && index < view.seenTo);
			}
		}
		if (view.nearEnd) hungry();
		seen?.(view.seenFrom, -top / window.innerHeight);
	};

	const onScroll = (): void => {
		if (queued) return;
		queued = true;
		requestAnimationFrame(now => {
			queued = false;
			// After a pause there is no speed to speak of.
			const spent = now - lastAt;
			const fast = spent < 100 && Math.abs(window.scrollY - lastY) / Math.max(1, spent) > FAST;
			lastY = window.scrollY;
			lastAt = now;
			draw(fast);
			window.clearTimeout(settle);
			if (fast) settle = window.setTimeout(() => draw(false), SETTLE);
		});
	};

	const refresh = (): void => {
		if (!size && !measure()) return;
		wrapper.dataset.live = '';
		draw(false);
	};

	const reveal = (index: number): void => {
		if (!size || index < 0 || index >= items().length) return;
		const box = arrange().boxes[index];
		const y = wrapper.getBoundingClientRect().top + box.y;
		// Under the top bar, or below the screen.
		const bar = document.querySelector('.nc-nav')?.getBoundingClientRect().bottom || 0;
		if (y < bar) window.scrollBy({ top: y - bar - gap, behavior: 'instant' });
		else if (y + box.h > window.innerHeight) window.scrollBy({ top: y + box.h - window.innerHeight + gap, behavior: 'instant' });
		draw(false);
		setActive(index);
		linkAt(index)?.focus({ preventScroll: true });
	};

	grid.tabIndex = -1;
	grid.addEventListener('focusin', event => {
		const { index } = (event.target as HTMLElement).dataset;
		if (index) setActive(Number(index));
	});
	grid.addEventListener('keydown', event => {
		if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
		const end = items().length - 1;
		if (end < 0 || !size) return;
		const moves: { [key: string]: () => number } = { ArrowLeft: () => active - 1, ArrowRight: () => active + 1, ArrowUp: () => beside(arrange().boxes, active, -1), ArrowDown: () => beside(arrange().boxes, active, 1), Home: () => 0, End: () => end };
		const to = moves[event.key]?.();
		if (to === undefined) return;
		event.preventDefault();
		reveal(to);
	});

	window.addEventListener('scroll', onScroll, { passive: true });
	window.addEventListener('resize', onScroll);
	// Its own width decides: 0 inside a closed tab, until there is room for it.
	let width = 0;
	new ResizeObserver(() => {
		if (wrapper.clientWidth <= 0 || wrapper.clientWidth == width) return;
		const scrolled = -wrapper.getBoundingClientRect().top;
		const above = layout && scrolled > 0 && layout.boxes.length ? viewOf(layout, -scrolled, window.innerHeight).seenFrom : 0;
		width = wrapper.clientWidth;
		if (!measure()) return;
		if (above > 0) {
			// The files at the top stay at the top when their places change.
			const { boxes, height } = arrange();
			wrapper.style.height = `${height}px`;
			window.scrollBy({ top: wrapper.getBoundingClientRect().top + boxes[above].y, behavior: 'instant' });
		}
		first = -1;
		refresh();
	}).observe(wrapper);

	return { refresh, reveal };
};

export { createGrid };
export type { Grid };
