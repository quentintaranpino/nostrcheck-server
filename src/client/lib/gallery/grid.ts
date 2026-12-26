/**
 * A grid of square tiles for any number of files. Only the rows around the
 * screen are in the page, whatever the length: the wrapper has the height of
 * all of them and the grid moves inside it. The columns are the CSS's to decide
 * (css/gallery.css), so the same grid fits a whole page or a small panel.
 *
 * Scrolling fast it only draws colours; the pictures are asked for when it slows
 * down, and the ones left behind are cancelled.
 */
import { createTile, dropTile, loadTile } from './tile.js';
import { rowsToDraw } from './rows.js';
import type { GalleryItem } from './source.js';

interface GridOptions {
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
	columns: () => number;
}

// Pixels per millisecond: from here on nobody is looking at the pictures.
const FAST = 4;
const SETTLE = 120;

const createGrid = (wrapper: HTMLElement, grid: HTMLElement, { items, hungry, seen }: GridOptions): Grid => {
	const drawn = new Map<number, HTMLElement>();
	let cols = 0;
	let tile = 0;
	let gap = 0;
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
		const tracks = style.gridTemplateColumns.split(' ').map(parseFloat).filter(size => size > 0);
		if (wrapper.clientWidth <= 0 || !tracks.length) return false;
		cols = tracks.length;
		tile = tracks[0];
		gap = parseFloat(style.columnGap) || 0;
		return true;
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
		if (!cols) return;
		const list = items();
		const step = tile + gap;
		const top = wrapper.getBoundingClientRect().top;
		const view = rowsToDraw({ count: list.length, cols, step, top, screen: window.innerHeight });

		const height = `${Math.max(0, view.rows * step - gap)}px`;
		if (wrapper.style.height != height) wrapper.style.height = height;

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
			if (!drawn.has(active) && view.to > view.from) setActive(Math.min(view.to - 1, view.seenFrom * cols));
			grid.style.transform = `translateY(${view.fromRow * step}px)`;
			first = view.from;
			last = view.to;
			if (refocus) grid.focus({ preventScroll: true });
		}

		if (!fast) {
			for (const [index, cell] of drawn) {
				const row = Math.floor(index / cols);
				loadTile(cell, list[index], tile, row >= view.seenFrom && row < view.seenTo);
			}
		}
		if (view.nearEnd) hungry();
		seen?.(Math.min(list.length - 1, view.seenFrom * cols), -top / window.innerHeight);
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
		if (!cols && !measure()) return;
		wrapper.dataset.live = '';
		draw(false);
	};

	const reveal = (index: number): void => {
		if (!cols || index < 0 || index >= items().length) return;
		const y = wrapper.getBoundingClientRect().top + Math.floor(index / cols) * (tile + gap);
		// Under the top bar, or below the screen.
		const bar = document.querySelector('.nc-nav')?.getBoundingClientRect().bottom || 0;
		if (y < bar) window.scrollBy({ top: y - bar - gap, behavior: 'instant' });
		else if (y + tile > window.innerHeight) window.scrollBy({ top: y + tile - window.innerHeight + gap, behavior: 'instant' });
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
		const moves: { [key: string]: number } = { ArrowLeft: active - 1, ArrowRight: active + 1, ArrowUp: active - cols, ArrowDown: Math.min(active + cols, end), Home: 0, End: end };
		const to = moves[event.key];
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
		const above = cols ? Math.floor(-wrapper.getBoundingClientRect().top / (tile + gap)) * cols : 0;
		width = wrapper.clientWidth;
		if (!measure()) return;
		if (above > 0) {
			// The files at the top stay at the top when the columns change.
			const step = tile + gap;
			wrapper.style.height = `${Math.ceil(items().length / cols) * step - gap}px`;
			window.scrollBy({ top: wrapper.getBoundingClientRect().top + Math.floor(above / cols) * step, behavior: 'instant' });
		}
		first = -1;
		refresh();
	}).observe(wrapper);

	return { refresh, reveal, columns: () => cols };
};

export { createGrid };
export type { Grid };
