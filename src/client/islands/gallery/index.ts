/**
 * The gallery, on its own page or inside another (the files of a profile):
 *   lib/gallery/source.ts - the files, page by page;
 *   lib/gallery/grid.ts   - the ones on screen, where lib/gallery/layout.ts puts them;
 *   lib/gallery/tile.ts   - one file;
 *   lib/gallery/where.ts  - the day on screen and the way back up.
 * This puts them together with the viewer and the line under the grid.
 *
 * Drawn by components/gallery.ejs, with the first files in it or empty.
 * Props: { path: the listing, next: where the page after those starts,
 *          layout: rows, grid or columns, hours: a line above the files of each one }
 */
import type { Mount } from '../index.js';
import { el } from '../../lib/dom.js';
import { createGrid } from '../../lib/gallery/grid.js';
import { createSource, kept } from '../../lib/gallery/source.js';
import { createWhere } from '../../lib/gallery/where.js';
import type { Kind } from '../../lib/gallery/layout.js';
import type { GalleryItem } from '../../lib/gallery/source.js';
import { playOnHover } from '../../lib/hover-video.js';
import { extOf, openViewer } from '../../lib/viewer.js';

// The files the server drew, read off their tiles.
const drawnItems = (grid: HTMLElement): GalleryItem[] => [...grid.querySelectorAll<HTMLAnchorElement>('a[data-id]')].map(({ href, dataset }) => ({
	id: Number(dataset.id),
	url: href,
	mime: dataset.mime || '',
	ext: extOf(href),
	sha256: dataset.hash || '',
	size: Number(dataset.size) || 0,
	dim: dataset.dim || '',
	pubkey: dataset.pubkey || '',
	created: Number(dataset.created) || 0,
	color: dataset.color || '',
}));

const mount: Mount = (root, props) => {
	const wrapper = root.querySelector<HTMLElement>('.nc-gal-wrapper');
	const list = root.querySelector<HTMLElement>('.nc-gal-grid');
	const status = root.querySelector<HTMLElement>('.nc-gal-status');
	const path = String(props.path || '');
	if (!wrapper || !list || !status || !path) return;

	const hours = props.hours == true;
	const back = kept(path);
	const first = drawnItems(list);
	// Coming back: the files that were there, not only the first ones.
	if (back) list.replaceChildren();

	const say = (): void => {
		const state = source.state();
		const count = source.items.length;
		status.dataset.kind = state;
		status.replaceChildren();
		if (state == 'loading') {
			const bones = el('div', 'nc-gal-skeleton');
			bones.setAttribute('aria-hidden', 'true');
			for (let i = count ? 1 : 3; i > 0; i--) bones.append(el('span', 'nc-skel nc-gal-skel'));
			status.append(bones, el('span', 'nc-sr', 'Loading files…'));
		} else if (state == 'failed') {
			const again = el('button', 'nc-button', 'Try again');
			again.type = 'button';
			again.addEventListener('click', source.retry);
			status.append(el('p', '', 'The files could not be loaded.'), again);
		} else if (state == 'end' && count == 0) status.append(el('p', '', 'No public files yet.'));
		else if (state == 'end' && count > 60) status.append(el('p', '', `That's all ${count.toLocaleString('en')} files.`));
	};

	const source = createSource(path, back || (first.length ? { items: first, next: Number(props.next) || null } : null), () => { say(); grid.refresh(); });
	const where = createWhere(root, list, hours);
	const grid = createGrid(wrapper, list, { kind: props.layout as Kind, hours, items: () => source.items, hungry: () => source.more(), seen: (index, screens) => where(source.items[index]?.created || 0, screens) });
	grid.refresh();
	if (back) window.scrollTo({ top: back.y, behavior: 'instant' });

	list.addEventListener('click', event => {
		// A new tab, a download: what the browser does with any link.
		if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
		const tile = (event.target as Element).closest<HTMLElement>('a[data-index]');
		if (!tile) return;
		event.preventDefault();
		openViewer({
			items: () => source.items,
			more: () => source.more(),
			exhausted: () => source.state() == 'end',
			closed: index => grid.reveal(index),
		}, Number(tile.dataset.index));
	});
	playOnHover(list, 'a[data-video]', tile => (tile as HTMLAnchorElement).href);
	// Leaving, to a profile for example: kept for the way back.
	window.addEventListener('pagehide', () => { if (wrapper.clientWidth > 0) source.keep(window.scrollY); });
};

export { mount };
