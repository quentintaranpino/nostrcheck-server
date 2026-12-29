/**
 * The upload form in a popup, for every "Upload" button but the one of its own
 * page ([data-upload-open], links to /media that work without this), and for
 * files dropped anywhere on the pages that show files. The form is the one of /media: its parts are
 * read from that page the first time, so there is only one.
 * Closing the popup doesn't stop what is going up.
 */
import { el, iconButton } from '../lib/dom.js';
import { toast } from '../lib/toast.js';

interface Popup { dialog: HTMLDialogElement; add: (files: File[]) => void }

let popup: Promise<Popup> | null = null;

const loadSheet = (from: Document): Promise<void> => new Promise(resolve => {
	const href = [...from.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].map(link => link.getAttribute('href') || '').find(url => /\/upload-[^/]*\.css/.test(url));
	if (!href || document.querySelector(`link[href="${CSS.escape(href)}"]`)) { resolve(); return; }
	const link = el('link');
	link.rel = 'stylesheet';
	link.href = href;
	link.addEventListener('load', () => resolve());
	link.addEventListener('error', () => resolve());
	document.head.append(link);
});

const build = async (): Promise<Popup> => {
	const response = await fetch('/media', { credentials: 'include' });
	if (!response.ok) throw new Error(`The server answered ${response.status}`);
	const page = new DOMParser().parseFromString(await response.text(), 'text/html');
	const form = page.querySelector<HTMLElement>('[data-upload]');
	const parts = [...page.querySelectorAll('[data-up-part]')];
	if (!form || parts.length == 0) throw new Error('The upload form is not there');
	const [{ initUpload }] = await Promise.all([import('./upload.js'), loadSheet(page)]);

	const dialog = el('dialog', 'nc-dialog nc-up-popup');
	dialog.setAttribute('aria-labelledby', 'up-popup-title');
	const head = el('div', 'nc-dialog-head');
	const title = el('h2', '', 'Upload');
	title.id = 'up-popup-title';
	const close = iconButton('nc-up-popup-close', 'Close', 'x');
	close.addEventListener('click', () => dialog.close());
	head.append(title, close);
	const body = el('div', 'nc-up-popup-body');
	body.dataset.loggedIn = form.dataset.loggedIn || '';
	body.dataset.pubkey = form.dataset.pubkey || '';
	body.append(...parts.map(part => document.importNode(part, true)));
	dialog.append(head, body);
	document.body.append(dialog);

	const add = initUpload(body);
	if (!add) throw new Error('The upload form is not there');

	// The page behind shows files: it is brought up to date once the popup is out of the way.
	let fresh = 0;
	const update = (): void => {
		if (fresh == 0) return;
		fresh = 0;
		document.dispatchEvent(new Event('files-changed'));
	};
	document.addEventListener('uploadsFinished', event => {
		const { done, failed } = (event as CustomEvent<{ done: number, failed: number }>).detail;
		fresh = done;
		if (dialog.open) return;
		if (failed > 0) toast(`${failed} ${failed == 1 ? 'file was' : 'files were'} not uploaded. Open Upload to see why.`, { tone: 'bad' });
		else if (done > 0) toast(`${done} ${done == 1 ? 'file' : 'files'} uploaded`, { tone: 'ok' });
		update();
	});
	dialog.addEventListener('close', update);
	// A click on the backdrop closes it, as anywhere else; one that started inside doesn't.
	let outside = false;
	dialog.addEventListener('pointerdown', event => { outside = event.target == dialog; });
	dialog.addEventListener('click', event => { if (event.target == dialog && outside) dialog.close(); });
	return { dialog, add };
};

const open = async (files: File[] = []): Promise<void> => {
	try {
		popup = popup || build();
		const { dialog, add } = await popup;
		if (!dialog.open) dialog.showModal();
		if (files.length > 0) add(files);
	} catch {
		popup = null;
		location.href = '/media';
	}
};

/** Wires the buttons and the drop. Only on pages with one of the buttons. */
const initUploadPopup = (): void => {
	document.addEventListener('click', event => {
		if (event.defaultPrevented || event.button != 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
		if (!(event.target as Element | null)?.closest?.('[data-upload-open]')) return;
		event.preventDefault();
		open();
	});

	// The pages that only have the button of the bars may take files for something else.
	if (!document.querySelector('main [data-upload-open]')) return;

	// Files from outside: a picture of the page being dragged is not one.
	let own = false;
	let depth = 0;
	const over = (on: boolean): void => { document.documentElement.toggleAttribute('data-dropping', on); };
	const ours = (event: DragEvent): boolean => !own && !document.querySelector('dialog[open]') && !!event.dataTransfer?.types.includes('Files');
	document.addEventListener('dragstart', () => { own = true; });
	document.addEventListener('dragend', () => { own = false; });
	document.addEventListener('dragenter', event => { if (ours(event)) { depth++; over(true); } });
	document.addEventListener('dragleave', () => { if (depth > 0 && --depth == 0) over(false); });
	document.addEventListener('dragover', event => { if (ours(event)) event.preventDefault(); });
	document.addEventListener('drop', event => {
		depth = 0;
		over(false);
		if (!ours(event)) return;
		event.preventDefault();
		open([...event.dataTransfer?.files || []]);
	});
};

export { initUploadPopup };
