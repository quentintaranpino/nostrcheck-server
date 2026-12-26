/**
 * Where a gallery gets its files: pages of a public listing, newest first, each
 * one starting where the last ended. It asks again by itself when the network or
 * the server fails, never repeats a file, and what it has can be kept in the tab
 * to come back to.
 */
import { blurColor } from '../../../lib/frontend/blur-color.js';
import { extOf } from '../viewer.js';
import type { ViewerItem } from '../viewer.js';

interface GalleryItem extends ViewerItem {
	id: number;
	// Average colour, shown until the picture is there.
	color: string;
}

interface ListFile { fileid?: number; pubkey?: string; tags?: string[][]; created_at?: number }

type SourceState = 'idle' | 'loading' | 'failed' | 'end';

interface Kept { items: GalleryItem[]; next: number | null; y: number; at: number }

interface Source {
	items: GalleryItem[];
	state: () => SourceState;
	more: () => void;
	retry: () => void;
	keep: (y: number) => void;
}

const PAGE = 60;
const TIMEOUT = 15000;
const WAITS = [600, 2000, 5000];
// Any id is under it: the first page is read like the others.
const TOP = Number.MAX_SAFE_INTEGER;
// What a tab keeps of a gallery, and for how long.
const KEEP_MAX = 2000;
const KEEP_MS = 30 * 60 * 1000;

const toItem = (file: ListFile): GalleryItem | null => {
	const tag = (key: string): string => String((file.tags || []).find(t => t[0] == key)?.[1] ?? '');
	const url = tag('url');
	const id = Number(file.fileid) || 0;
	if (!url || !id) return null;
	return {
		id,
		url,
		mime: tag('m'),
		ext: extOf(url),
		sha256: tag('ox') || tag('x'),
		size: Number(tag('size')) || 0,
		dim: tag('dim'),
		pubkey: String(file.pubkey || ''),
		created: Number(file.created_at) || 0,
		color: blurColor(tag('blurhash')),
	};
};

const pause = (ms: number): Promise<void> => new Promise(resolve => { window.setTimeout(resolve, ms); });

// One page, with a few tries. A refusal (4xx) is final, except for too many requests.
const readPage = async (url: string): Promise<{ files: ListFile[], next: number | null }> => {
	for (let attempt = 0; ; attempt++) {
		let wait = WAITS[attempt] || 0;
		try {
			const response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(TIMEOUT) });
			if (response.ok) {
				const { files, next } = await response.json();
				return { files: Array.isArray(files) ? files : [], next: Number(next) || null };
			}
			if (response.status < 500 && response.status != 429) wait = 0;
			else if (wait) wait = Math.max(wait, Math.min(30, Number(response.headers.get('Retry-After')) || 0) * 1000);
		} catch { /* no network, or too slow: try again */ }
		if (!wait) throw new Error('The files could not be read');
		await pause(wait);
	}
};

const storeKey = (path: string): string => `gallery:${path}`;

/**
 * What this tab kept of a gallery, when the visitor comes back to the page.
 * @param path - The listing it reads.
 */
const kept = (path: string): Kept | null => {
	const [entry] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
	if (entry?.type != 'back_forward') return null;
	try {
		const saved = JSON.parse(sessionStorage.getItem(storeKey(path)) || 'null') as Kept | null;
		return saved && Date.now() - saved.at < KEEP_MS && saved.items.length ? saved : null;
	} catch { return null; }
};

/**
 * @param path - The listing: /api/v2/media/listpublic, or a key's own.
 * @param first - Files already there, and where the next page starts (null: there is none).
 * @param changed - Called when there are more files or the state changes.
 */
const createSource = (path: string, first: { items: GalleryItem[], next: number | null } | null, changed: () => void): Source => {
	const items: GalleryItem[] = first ? first.items : [];
	const seen = new Set(items.map(item => item.id));
	let next = first ? first.next : TOP;
	let state: SourceState = next == null ? 'end' : 'idle';

	const read = async (): Promise<void> => {
		const from = next as number;
		state = 'loading';
		changed();
		try {
			const page = await readPage(`${path}?limit=${PAGE}&before=${from}`);
			for (const file of page.files) {
				const item = toItem(file);
				if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
			}
			// Not moving forward would ask for the same page for ever.
			next = page.next != null && page.next < from ? page.next : null;
			state = next == null ? 'end' : 'idle';
		} catch {
			state = 'failed';
		}
		changed();
	};

	const more = (): void => { if (state == 'idle') read(); };
	const retry = (): void => { if (state == 'failed') read(); };
	window.addEventListener('online', retry);

	const keep = (y: number): void => {
		try {
			if (items.length == 0 || items.length > KEEP_MAX) sessionStorage.removeItem(storeKey(path));
			else sessionStorage.setItem(storeKey(path), JSON.stringify({ items, next, y, at: Date.now() } satisfies Kept));
		} catch { /* storage full or blocked */ }
	};

	return { items, state: () => state, more, retry, keep };
};

export { createSource, kept };
export type { GalleryItem, Source };
