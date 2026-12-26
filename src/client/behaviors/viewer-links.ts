/**
 * Server-rendered file links that open in the shared viewer instead of
 * navigating: `<ul data-viewer-group>` with `<a data-viewer-item>` inside,
 * each carrying data-mime, data-hash, data-dim, data-pubkey, data-size and
 * data-created. The arrow keys
 * walk the group. Ctrl/Cmd/Shift-click and middle click still open the file.
 * The viewer module is only fetched on the first click.
 */
import type { ViewerItem } from '../lib/viewer.js';
import { playOnHover } from '../lib/hover-video.js';

const initViewerLinks = (): void => {

	for (const group of document.querySelectorAll<HTMLElement>('[data-viewer-group]')) {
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
