/**
 * Public gallery. Same engine as the legacy component (virtual scroll, keyset
 * cursor, blurhash placeholders, one shared video observer) with the v8 skin
 * and a native <dialog> viewer instead of the Bootstrap media modal.
 *
 * Only ~60 tiles live in the DOM at any time: the wrapper takes the full
 * virtual height and the grid inside is translated to the rows around the
 * viewport. The feed is >100k files on nostrcheck.me.
 *
 * Props: { source: 'public' | 'vanity', pubkey?: string }
 */
import { decode } from 'blurhash';
import type { Mount } from '../index.js';
import { openViewer, extOf, formatSize, IMAGE_EXT, VIDEO_EXT, AUDIO_EXT } from '../../lib/viewer.js';
import type { ViewerItem } from '../../lib/viewer.js';
import { reducedMotion, thumbUrl } from '../../lib/thumb.js';

interface ListFile {
	fileid?: number;
	pubkey?: string;
	tags?: string[][];
	created_at?: number;
	[key: string]: unknown;
}

interface Item extends ViewerItem {
	id: number;
	blurhash: string;
}

const GAP = 4;
const MIN_TILE = 220;
const PAGE_SIZE = 60;
const BUFFER_ROWS = 3;

const tag = (file: ListFile, key: string): string => {
	const found = (file.tags || []).find(t => t[0] == key);
	return found ? String(found[1] ?? '') : String(file[key] ?? '');
};

const toItem = (file: ListFile): Item | null => {
	const url = tag(file, 'url');
	if (!url) return null;
	return {
		id: Number(file.fileid) || 0,
		url,
		mime: tag(file, 'm'),
		ext: extOf(url),
		sha256: tag(file, 'ox') || tag(file, 'x'),
		size: Number(tag(file, 'size')) || 0,
		dim: tag(file, 'dim'),
		blurhash: tag(file, 'blurhash'),
		pubkey: String(file.pubkey || ''),
		created: Number(file.created_at) || 0,
	};
};

const el = <K extends keyof HTMLElementTagNameMap>(name: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
	const node = document.createElement(name);
	if (className) node.className = className;
	if (text) node.textContent = text;
	return node;
};

const paintBlurhash = (canvas: HTMLCanvasElement, hash: string): void => {
	try {
		const pixels = decode(hash, 32, 32);
		const ctx = canvas.getContext('2d');
		if (!ctx) return;
		const data = ctx.createImageData(32, 32);
		data.data.set(pixels);
		ctx.putImageData(data, 0, 0);
	} catch { /* the placeholder stays the surface colour */ }
};

const mount: Mount = (root, props) => {

	const source = props.source == 'vanity' && typeof props.pubkey == 'string' ? 'vanity' : 'public';
	const pubkey = typeof props.pubkey == 'string' ? props.pubkey : '';

	const state = {
		items: [] as Item[],
		cursor: null as number | null,
		loading: false,
		exhausted: false,
		failed: false,
		cols: 4,
		tile: 220,
		range: { start: -1, end: -1 },
		scheduled: false,
		aborter: null as AbortController | null,
	};

	// ── Skeleton ──────────────────────────────────────────────
	const wrapper = el('div', 'nc-gal-wrapper');
	const grid = el('div', 'nc-gal-grid');
	grid.setAttribute('role', 'list');
	wrapper.append(grid);
	const status = el('div', 'nc-gal-status');
	status.setAttribute('aria-live', 'polite');
	root.append(wrapper, status);

	const setStatus = (kind: '' | 'loading' | 'empty' | 'error' | 'end'): void => {
		status.replaceChildren();
		status.dataset.kind = kind;
		// Skeleton tiles in the real grid's shape: three rows before the first page,
		// one row under the grid while the next page comes in.
		if (kind == 'loading') {
			const skeleton = el('div', 'nc-gal-skeleton');
			skeleton.setAttribute('aria-hidden', 'true');
			skeleton.style.setProperty('--cols', String(state.cols));
			const cells = state.cols * (state.items.length == 0 ? 3 : 1);
			for (let i = 0; i < cells; i++) skeleton.append(el('span', 'nc-gal-skel'));
			status.append(skeleton, el('span', 'nc-sr', 'Loading files…'));
		}
		if (kind == 'empty') status.append(el('p', '', 'No public files yet.'));
		if (kind == 'end' && state.items.length > PAGE_SIZE) status.append(el('p', '', `That's all ${state.items.length.toLocaleString('en')} files.`));
		if (kind == 'error') {
			status.append(el('p', '', 'The files could not be loaded.'));
			const retry = el('button', 'nc-button', 'Try again');
			retry.type = 'button';
			retry.addEventListener('click', () => { state.failed = false; loadNextPage(); });
			status.append(retry);
		}
	};

	// One observer for every video tile: attaches src on first sight, plays
	// while visible, pauses otherwise.
	const still = reducedMotion();
	const videos = new IntersectionObserver(entries => {
		for (const entry of entries) {
			const video = entry.target as HTMLVideoElement;
			if (entry.isIntersecting) {
				// Less motion asked for: a still frame, no playing.
				if (!video.src && video.dataset.src) video.src = video.dataset.src + (still ? '#t=0.1' : '');
				if (!still) video.play().catch(() => undefined);
			} else {
				video.pause();
			}
		}
	}, { rootMargin: '200px', threshold: 0.1 });

	// ── Layout ────────────────────────────────────────────────
	const measure = (): void => {
		const width = wrapper.clientWidth;
		if (width <= 0) return;
		state.cols = Math.max(2, Math.floor((width + GAP) / (MIN_TILE + GAP)));
		state.tile = Math.floor((width - (state.cols - 1) * GAP) / state.cols);
		grid.style.setProperty('--cols', String(state.cols));
	};

	const createTile = (item: Item, index: number): HTMLElement => {
		const cell = el('div', 'nc-gal-cell');
		cell.setAttribute('role', 'listitem');
		const tile = el('button', 'nc-gal-tile');
		tile.type = 'button';
		tile.dataset.index = String(index);
		cell.append(tile);
		tile.setAttribute('aria-label', `${item.ext.toUpperCase() || 'File'}${item.size ? ', ' + formatSize(item.size) : ''}`);

		if (item.blurhash) {
			const canvas = el('canvas', 'nc-gal-blur');
			canvas.width = 32;
			canvas.height = 32;
			canvas.setAttribute('aria-hidden', 'true');
			paintBlurhash(canvas, item.blurhash);
			tile.append(canvas);
		}

		if (IMAGE_EXT.includes(item.ext)) {
			const img = el('img');
			img.alt = '';
			img.loading = 'lazy';
			img.decoding = 'async';
			img.src = thumbUrl(item.url, state.tile);
			// A cached image has already loaded and won't fire load again: mark it
			// now, or every remount during scroll would fade in and flash.
			if (img.complete && img.naturalWidth > 0) img.classList.add('is-loaded');
			else img.addEventListener('load', () => img.classList.add('is-loaded'), { once: true });
			img.addEventListener('error', () => img.remove(), { once: true });
			tile.append(img);
		} else if (VIDEO_EXT.includes(item.ext)) {
			const video = el('video');
			video.dataset.src = item.url;
			video.preload = 'metadata';
			video.muted = true;
			video.loop = true;
			video.playsInline = true;
			video.addEventListener('loadeddata', () => video.classList.add('is-loaded'), { once: true });
			tile.append(video, el('span', 'nc-gal-kind', 'Video'));
			videos.observe(video);
		} else {
			tile.append(el('span', 'nc-gal-ext', AUDIO_EXT.includes(item.ext) ? 'Audio' : '.' + (item.ext || 'file')));
		}
		return cell;
	};

	// What is in the grid now, by position in the list.
	const drawn = new Map<number, HTMLElement>();
	const render = (): void => {
		if (wrapper.clientWidth <= 0) return;
		if (state.items.length == 0) {
			grid.replaceChildren();
			drawn.clear();
			wrapper.style.height = '0px';
			return;
		}
		const rowH = state.tile + GAP;
		const rows = Math.ceil(state.items.length / state.cols);
		wrapper.style.height = rows * rowH - GAP + 'px';

		const top = wrapper.getBoundingClientRect().top + window.scrollY;
		const firstVisible = Math.max(0, Math.floor((window.scrollY - top) / rowH));
		const lastVisible = Math.max(0, Math.ceil((window.scrollY + window.innerHeight - top) / rowH));
		const startRow = Math.max(0, firstVisible - BUFFER_ROWS);
		const endRow = Math.min(rows - 1, lastVisible + BUFFER_ROWS);
		const start = startRow * state.cols;
		const end = Math.min(state.items.length, (endRow + 1) * state.cols);

		if (state.range.start != start || state.range.end != end) {
			// Tiles still in range stay as they are: the focused one keeps the
			// focus and pictures don't load twice.
			for (const [index, cell] of drawn) {
				if (index >= start && index < end) continue;
				const video = cell.querySelector('video');
				if (video) { videos.unobserve(video); video.pause(); }
				cell.remove();
				drawn.delete(index);
			}
			const first = grid.firstElementChild;
			const kept = drawn.size ? Math.min(...drawn.keys()) : Infinity;
			for (let i = start; i < end; i++) {
				if (drawn.has(i)) continue;
				const cell = createTile(state.items[i], i);
				drawn.set(i, cell);
				grid.insertBefore(cell, i < kept ? first : null);
			}
			grid.style.transform = `translateY(${startRow * rowH}px)`;
			state.range = { start, end };
		}

		if (lastVisible >= rows - 5) loadNextPage();
	};

	const schedule = (): void => {
		if (state.scheduled) return;
		state.scheduled = true;
		requestAnimationFrame(() => { state.scheduled = false; render(); });
	};

	// ── Data ──────────────────────────────────────────────────
	const loadNextPage = async (): Promise<void> => {
		if (state.loading || state.exhausted || state.failed) return;
		state.loading = true;
		setStatus('loading');

		const params = new URLSearchParams({ limit: String(PAGE_SIZE), count: String(PAGE_SIZE) });
		if (state.cursor != null) params.set('before', String(state.cursor));
		const url = source == 'vanity' ? `/api/v2/media/vanity/${pubkey}?${params}` : `/api/v2/media/listpublic?${params}`;

		state.aborter = new AbortController();
		let files: ListFile[] = [];
		try {
			const response = await fetch(url, { credentials: 'omit', signal: state.aborter.signal });
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const payload = await response.json();
			files = Array.isArray(payload) ? payload : (payload.files || []);
		} catch (error) {
			state.loading = false;
			if ((error as Error).name == 'AbortError') return;
			state.failed = true;
			setStatus('error');
			return;
		}

		const items = files.map(toItem).filter((item): item is Item => item != null);
		state.items.push(...items);

		// Keyset: the next page starts below the smallest id seen. No progress
		// means the end, whatever the page size says.
		const ids = files.map(file => Number(file.fileid)).filter(id => Number.isFinite(id) && id > 0);
		const min = ids.length ? Math.min(...ids) : null;
		if (min == null || (state.cursor != null && min >= state.cursor) || files.length < PAGE_SIZE) state.exhausted = true;
		if (min != null) state.cursor = min;

		state.loading = false;
		setStatus(state.items.length == 0 ? 'empty' : state.exhausted ? 'end' : '');
		state.range = { start: -1, end: -1 };
		render();
	};

	// ── Viewer (lib/viewer.ts, shared with the home) ──────────
	grid.addEventListener('click', event => {
		const tile = (event.target as Element).closest<HTMLElement>('.nc-gal-tile');
		if (!tile) return;
		openViewer({ items: () => state.items, more: () => { loadNextPage(); }, exhausted: () => state.exhausted }, Number(tile.dataset.index));
	});

	// ── Start ─────────────────────────────────────────────────
	// Sized by its own width, which is 0 inside a closed tab: it starts, and
	// measures again, when there is room for it.
	window.addEventListener('scroll', schedule, { passive: true });
	window.addEventListener('resize', schedule);
	let width = 0;
	new ResizeObserver(() => {
		if (wrapper.clientWidth <= 0 || wrapper.clientWidth == width) return;
		const first = width == 0;
		width = wrapper.clientWidth;
		measure();
		state.range = { start: -1, end: -1 };
		if (first && state.items.length == 0) loadNextPage();
		else schedule();
	}).observe(wrapper);
};

export { mount };
