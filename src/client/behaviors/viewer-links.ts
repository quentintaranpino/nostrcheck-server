/**
 * Server-rendered file links that open in the shared viewer instead of
 * navigating: `<ul data-viewer-group>` with `<a data-viewer-item>` inside,
 * each carrying data-mime, data-hash, data-dim, data-pubkey, data-size and
 * data-created. The arrow keys
 * walk the group. Ctrl/Cmd/Shift-click and middle click still open the file.
 * The viewer module is only fetched on the first click.
 */
import type { ViewerItem } from '../lib/viewer.js';
import { el } from '../lib/dom.js';
import { playOnHover } from '../lib/hover-video.js';

// A thumbnail that doesn't load, the second time either, leaves its place to the format in words.
const nameBrokenThumbs = (group: HTMLElement): void => {
	const tried = new WeakSet<HTMLImageElement>();
	const failed = (img: HTMLImageElement): void => {
		if (!tried.has(img)) {
			tried.add(img);
			window.setTimeout(() => { img.src = img.src; }, 2500);
			return;
		}
		const format = /\.([a-z0-9]{2,5})(?:\?|$)/i.exec(img.src)?.[1] || 'file';
		img.replaceWith(el('span', 'nc-file-ext', format.toUpperCase()));
	};
	group.addEventListener('error', event => { if (event.target instanceof HTMLImageElement) failed(event.target); }, true);
	// Some may have failed before this ran.
	for (const img of group.querySelectorAll('img')) if (img.complete && img.naturalWidth == 0 && img.currentSrc) failed(img);
};

const initViewerLinks = (): void => {

	for (const group of document.querySelectorAll<HTMLElement>('[data-viewer-group]')) {
		nameBrokenThumbs(group);
		playOnHover(group, 'a[data-video]', tile => (tile as HTMLAnchorElement).href);
		group.addEventListener('click', async event => {
			const link = (event.target as Element).closest<HTMLAnchorElement>('a[data-viewer-item]');
			if (!link || event.ctrlKey || event.metaKey || event.shiftKey || event.button != 0) return;
			event.preventDefault();

			const { openViewer, extOf } = await import('../lib/viewer.js');
			const links = [...group.querySelectorAll<HTMLAnchorElement>('a[data-viewer-item]')];
			const items: ViewerItem[] = links.map(a => ({
				url: a.href,
				mime: a.dataset.mime || '',
				ext: extOf(a.href),
				sha256: a.dataset.hash || '',
				size: Number(a.dataset.size) || 0,
				dim: a.dataset.dim || '',
				pubkey: a.dataset.pubkey || '',
				created: Number(a.dataset.created) || 0,
			}));
			openViewer({ items: () => items }, links.indexOf(link));
		});
	}
};

export { initViewerLinks };
