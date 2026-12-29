/**
 * One file in a gallery: a link to it, with its colour, its thumbnail and, when
 * it isn't a picture, what it is. components/gallery.ejs draws the same markup.
 */
import { el } from '../dom.js';
import { shapeUrl } from '../thumb.js';
import { IMAGE_EXT, VIDEO_EXT } from '../viewer.js';
import type { GalleryItem } from './source.js';
import { sizeText } from '../../../lib/frontend/size.js';

const isVideo = (item: GalleryItem): boolean => item.mime.startsWith('video/') || VIDEO_EXT.includes(item.ext);
const hasPicture = (item: GalleryItem): boolean => isVideo(item) || item.mime.startsWith('image/') || IMAGE_EXT.includes(item.ext);

// Nothing to show, or it doesn't load: its format, in words.
const showFormat = (tile: Element, item: GalleryItem): void => {
	if (!tile.querySelector('.nc-gal-ext')) tile.prepend(el('span', 'nc-gal-ext', (item.ext || 'file').toUpperCase()));
};

/** Builds the tile without asking for its picture (see loadTile). */
const createTile = (item: GalleryItem): HTMLLIElement => {
	const cell = el('li', 'nc-gal-cell');
	const tile = el('a', 'nc-gal-tile');
	tile.href = item.url;
	const label = isVideo(item) ? 'Video' : hasPicture(item) ? 'Picture' : `${(item.ext || 'other').toUpperCase()} file`;
	tile.setAttribute('aria-label', [label, item.size ? sizeText(item.size) : ''].filter(Boolean).join(', '));
	if (item.color) tile.style.backgroundColor = item.color;
	if (hasPicture(item)) {
		const img = el('img', 'is-coming');
		img.alt = '';
		img.decoding = 'async';
		img.draggable = false;
		tile.append(img);
	} else showFormat(tile, item);
	if (isVideo(item)) {
		tile.dataset.video = '';
		tile.append(el('span', 'nc-gal-kind', 'Video'));
	}
	cell.append(tile);
	return cell;
};

/**
 * Asks for the picture of a tile, once.
 * @param height - Of the tile, in CSS pixels.
 * @param urgent - It is on screen, not next to it.
 */
const loadTile = (cell: HTMLElement, item: GalleryItem, height: number, urgent: boolean): void => {
	const img = cell.querySelector('img');
	if (!img || img.dataset.asked !== undefined) return;
	img.dataset.asked = '';
	// Drawn by the server, it has its source already; it may have failed before this ran.
	const src = img.getAttribute('src') || shapeUrl(item.url, height);
	let tries = 0;
	const failed = (): void => {
		if (!img.getAttribute('src')) return;
		if (tries++ == 0) { window.setTimeout(() => { if (img.isConnected) { img.removeAttribute('srcset'); img.src = src; } }, 2500); return; }
		const tile = img.parentElement;
		img.remove();
		if (tile) showFormat(tile, item);
	};
	img.addEventListener('load', () => img.classList.remove('is-coming'));
	img.addEventListener('error', failed);
	if (!img.getAttribute('src')) {
		img.fetchPriority = urgent ? 'high' : 'low';
		img.src = src;
		// Already in the browser: no fade.
		if (img.complete && img.naturalWidth > 0) img.classList.remove('is-coming');
	} else if (img.complete && img.naturalWidth == 0 && img.loading != 'lazy') failed();
};

/** Lets go of a tile that leaves the page: a picture on its way is cancelled. */
const dropTile = (cell: HTMLElement): void => {
	const img = cell.querySelector('img');
	if (img && !img.complete) { img.removeAttribute('srcset'); img.removeAttribute('src'); }
	cell.remove();
};

export { createTile, loadTile, dropTile };
