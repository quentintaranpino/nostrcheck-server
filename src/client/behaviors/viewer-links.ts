/**
 * Server-rendered file links that open in the shared viewer instead of
 * navigating: `<ul data-viewer-group>` with `<a data-viewer-item>` inside,
 * each carrying data-mime, data-hash, data-dim, data-pubkey, data-size and
 * data-created. The arrow keys walk the group. With data-viewer-own on the list
 * the files are of who is looking (data-hidden, data-tags): hide, delete and tags. Ctrl/Cmd/Shift-click and middle click still open the file.
 * The viewer module is only fetched on the first click.
 */
import type { ViewerItem, ViewerSession } from '../lib/viewer.js';
import { el } from '../lib/dom.js';
import { playOnHover } from '../lib/hover-video.js';
import { toast } from '../lib/toast.js';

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

// What the owner can do from the viewer. The rows of the page follow: the same file
// can be in more than one list.
const ownSession = async (items: ViewerItem[]): Promise<Partial<ViewerSession>> => {
	const { changeOwnFile, confirmDelete } = await import('../lib/own-files.js');
	const rowsOf = (item: ViewerItem): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(`[data-viewer-own] a[data-hash="${CSS.escape(item.sha256)}"]`)];
	let known: string[] = [];
	fetch('/api/v2/account/tags', { credentials: 'include' }).then(r => r.json()).then(data => { known = (data.tags || []).map((t: { tag: string }) => t.tag); }).catch(() => undefined);
	return {
		knownTags: () => known,
		setHidden: async (item, hidden) => {
			const { problem } = await changeOwnFile(item.sha256, hidden ? 'hide' : 'show');
			if (problem) { toast(`Not changed: ${problem}.`, { tone: 'bad' }); return false; }
			item.hidden = hidden;
			for (const row of rowsOf(item)) row.toggleAttribute('data-hidden', hidden);
			return true;
		},
		remove: async item => {
			if (!(await confirmDelete(1))) return false;
			const { problem } = await changeOwnFile(item.sha256, 'delete');
			if (problem) { toast(`Not deleted: ${problem}.`, { tone: 'bad' }); return false; }
			for (const row of rowsOf(item)) row.closest('li')?.remove();
			items.splice(items.indexOf(item), 1);
			toast('File deleted', { tone: 'ok' });
			return true;
		},
		setTag: async (item, text, add) => {
			const { problem, tags } = await changeOwnFile(item.sha256, add ? 'tag' : 'untag', text.split(','));
			if (problem) return `Not saved: ${problem}.`;
			const now = item.tags || [];
			item.tags = add ? [...new Set([...now, ...tags])].sort() : now.filter(tag => !tags.includes(tag));
			for (const row of rowsOf(item)) row.dataset.tags = item.tags.join(',');
			return '';
		},
	};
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
			const own = group.dataset.viewerOwn != undefined;
			const items: ViewerItem[] = links.map(a => ({
				url: a.href,
				mime: a.dataset.mime || '',
				ext: extOf(a.href),
				sha256: a.dataset.hash || '',
				size: Number(a.dataset.size) || 0,
				dim: a.dataset.dim || '',
				pubkey: a.dataset.pubkey || '',
				created: Number(a.dataset.created) || 0,
				own,
				hidden: own && a.dataset.hidden != undefined,
				tags: a.dataset.tags ? a.dataset.tags.split(',') : [],
			}));
			openViewer({ items: () => items, ...(own ? await ownSession(items) : {}) }, links.indexOf(link));
		});
	}
};

export { initViewerLinks };
