/**
 * The media viewer: one native <dialog>, shared by every page that shows files
 * (gallery, home, search). The file on the left, a side panel on the right in
 * three fixed zones so it has the same shape wherever it was opened from:
 *   who   - position in the list, close, the uploader;
 *   what  - one summary line and every detail row ("—" when unknown);
 *   act   - open original, copy link / hash, download, report; pinned. On
 *           the owner's own files, hide / show and delete instead of report.
 *
 * The caller hands a session: a function that returns the current list (it can
 * grow while the viewer is open) and, optionally, how to load more of it.
 */
import { npubEncode } from 'nostr-tools/nip19';
import { docKindOf, mountPreview } from './file-preview.js';
import { el, icon, iconButton, relative, robotNode } from './dom.js';

interface ViewerItem {
	url: string;
	mime: string;
	ext: string;
	sha256: string;
	size: number;
	dim: string;
	pubkey: string;
	created: number;
	// The viewer's own file: no report form.
	own?: boolean;
	// Own file kept out of the public listings.
	hidden?: boolean;
}

interface ViewerSession {
	items: () => ViewerItem[];
	// Asked for more when the viewer gets close to the end of the list.
	more?: () => void;
	// Whether there is nothing left to load; without it the list is complete.
	exhausted?: () => boolean;
	// Own files: hide / show and delete from the viewer. Each resolves to
	// whether it was done (the page confirms a delete), and the list it
	// hands back from items() already reflects it.
	setHidden?: (item: ViewerItem, hidden: boolean) => Promise<boolean>;
	remove?: (item: ViewerItem) => Promise<boolean>;
}

const IMAGE_EXT = ['webp', 'gif', 'jpg', 'jpeg', 'png', 'avif'];
const VIDEO_EXT = ['mp4', 'mov', 'webm'];
const AUDIO_EXT = ['mp3', 'wav', 'ogg', 'm4a', 'flac'];

const extOf = (url: string): string => (url.split('?')[0].split('#')[0].split('.').pop() || '').toLowerCase();

const formatSize = (bytes: number): string => {
	if (!bytes) return '';
	if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(1) + ' GB';
	if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
	return Math.max(1, Math.round(bytes / 1024)) + ' KB';
};





const kindOf = (item: ViewerItem): 'image' | 'video' | 'audio' | 'file' => {
	if (item.mime.startsWith('image/') || IMAGE_EXT.includes(item.ext)) return 'image';
	if (item.mime.startsWith('video/') || VIDEO_EXT.includes(item.ext)) return 'video';
	if (item.mime.startsWith('audio/') || AUDIO_EXT.includes(item.ext)) return 'audio';
	return 'file';
};

// A file without a picture comes as "0x0" or "NaNxNaN".
const hasDim = (item: ViewerItem): boolean => /^\d+x\d+$/.test(item.dim) && item.dim != '0x0';

// "WEBP image, 800 × 800, 79 KB": the file in one line.
const summary = (item: ViewerItem): string => {
	const format = (item.mime.split('/')[1] || item.ext || 'file').replace(/^x-/, '').toUpperCase();
	const kind = kindOf(item);
	const parts = [`${format} ${kind == 'file' ? 'file' : kind}`];
	if (hasDim(item)) parts.push(item.dim.replace('x', ' × '));
	if (item.size) parts.push(formatSize(item.size));
	return parts.join(', ');
};


const npubOf = (hex: string): string => { try { return npubEncode(hex); } catch { return ''; } };

// ── The dialog, built once ─────────────────────────────────────
let dialog: HTMLDialogElement | null = null;
let stage: HTMLElement;
let position: HTMLElement;
let who: HTMLElement;
let what: HTMLElement;
let act: HTMLElement;
let prev: HTMLButtonElement;
let next: HTMLButtonElement;
let session: ViewerSession | null = null;
let viewing = -1;
// Frees the preview on the stage: a font, a model, a transfer under way.
let stopPreview: (() => void) | null = null;

const copyTo = async (button: HTMLButtonElement, text: string): Promise<void> => {
	const label = button.querySelector('span');
	const before = label?.textContent || '';
	try { await navigator.clipboard.writeText(text); if (label) label.textContent = 'Copied'; } catch { if (label) label.textContent = 'Copy failed'; }
	setTimeout(() => { if (label) label.textContent = before; }, 1500);
};

const fact = (label: string, value: string | Node, copyValue = ''): HTMLElement => {
	const row = el('div', 'nc-view-fact');
	const dd = el('dd');
	if (typeof value == 'string') dd.textContent = value || '—';
	else dd.append(value);
	if (copyValue) {
		const copy = iconButton('nc-view-copy', `Copy ${label.toLowerCase()}`, 'copy');
		copy.addEventListener('click', async () => {
			try { await navigator.clipboard.writeText(copyValue); copy.dataset.copied = ''; setTimeout(() => delete copy.dataset.copied, 1500); } catch { /* clipboard blocked */ }
		});
		dd.append(copy);
	}
	row.append(el('dt', '', label), dd);
	return row;
};

const reportForm = (item: ViewerItem): HTMLFormElement => {
	const form = el('form', 'nc-view-report');
	form.hidden = true;
	const select = el('select');
	select.required = true;
	select.setAttribute('aria-label', 'Report type');
	const types: [string, string][] = [['', 'Choose a reason'], ['nudity', 'Nudity / NSFW'], ['spam', 'Spam'], ['malware', 'Malware'], ['profanity', 'Profanity'], ['illegal', 'Illegal content'], ['csam', 'CSAM'], ['other', 'Other']];
	for (const [value, text] of types) select.append(new Option(text, value));
	const reason = el('textarea');
	reason.maxLength = 500;
	reason.rows = 2;
	reason.placeholder = 'What is wrong with it (optional)';
	const send = el('button', 'nc-button nc-button-danger', 'Send report');
	send.type = 'submit';
	const feedback = el('p', 'nc-view-report-feedback');
	feedback.setAttribute('aria-live', 'polite');
	form.append(
		el('p', 'nc-view-report-note', 'Signed with your Nostr key as a NIP-56 report (needs a NIP-07 extension). A CSAM report hides the file at once.'),
		select, reason, send, feedback);

	form.addEventListener('submit', async event => {
		event.preventDefault();
		const nostr = (window as unknown as { nostr?: { signEvent: (e: object) => Promise<object> } }).nostr;
		if (!nostr) { feedback.textContent = 'No NIP-07 extension found, the report cannot be signed.'; return; }
		send.disabled = true;
		try {
			const signed = await nostr.signEvent({
				kind: 1984,
				created_at: Math.floor(Date.now() / 1000),
				tags: [['x', item.sha256, select.value]],
				content: reason.value.trim() || `Reported as ${select.value}`,
			});
			const response = await fetch('/report', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(signed) });
			feedback.textContent = response.ok ? 'Report sent. Thanks for letting us know.' : `The server rejected the report (${response.status}).`;
		} catch {
			feedback.textContent = 'The report could not be signed or sent.';
		} finally {
			send.disabled = false;
		}
	});
	return form;
};

const clearStage = (): void => {
	stopPreview?.();
	stopPreview = null;
	stage.replaceChildren();
};

const renderStage = (item: ViewerItem): void => {
	clearStage();
	const kind = kindOf(item);
	const doc = kind == 'file' ? docKindOf(item.mime, item.ext) : null;
	if (kind == 'image') {
		const img = el('img');
		img.alt = '';
		img.src = item.url;
		stage.append(img);
	} else if (kind == 'video') {
		const video = el('video');
		video.src = item.url;
		video.controls = true;
		video.autoplay = true;
		video.playsInline = true;
		stage.append(video);
	} else if (kind == 'audio') {
		const audio = el('audio');
		audio.src = item.url;
		audio.controls = true;
		stage.append(audio);
	} else if (doc) {
		const host = el('div', 'nc-fp');
		stage.append(host);
		stopPreview = mountPreview(host, item.url, doc);
	} else {
		const none = el('div', 'nc-view-noview');
		none.append(el('strong', '', '.' + (item.ext || 'file')), el('span', '', 'No preview for this type. Download it to open it.'));
		stage.append(none);
	}
};

const renderWho = (item: ViewerItem): void => {
	who.replaceChildren();
	if (!item.pubkey) {
		who.append(el('p', 'nc-view-anon', 'Uploaded anonymously.'));
		return;
	}
	const npub = npubOf(item.pubkey);
	const link = el('a', 'nc-view-uploader');
	link.href = `/api/v2/profile/${item.pubkey}`;
	const avatar = el('span', 'nc-view-avatar');
	avatar.append(robotNode(item.pubkey));
	link.append(avatar);
	const text = el('span', 'nc-view-uploader-text');
	text.append(el('span', 'nc-view-uploader-label', 'Uploaded by'), el('span', 'nc-view-npub', npub ? npub.slice(0, 14) + '…' + npub.slice(-6) : item.pubkey.slice(0, 16) + '…'));
	link.append(text);
	who.append(link);
};

const renderWhat = (item: ViewerItem): void => {
	what.replaceChildren();
	what.append(el('p', 'nc-view-summary', summary(item)));
	const facts = el('dl', 'nc-view-facts');
	const uploaded = item.created ? `${new Date(item.created * 1000).toLocaleDateString('en-GB', { dateStyle: 'medium' })} · ${relative(item.created)}` : '';
	facts.append(
		fact('Uploaded', uploaded),
		fact('Type', item.mime || (item.ext ? '.' + item.ext : '')),
		fact('Dimensions', hasDim(item) ? item.dim.replace('x', ' × ') + ' px' : ''),
		fact('Size', item.size ? `${formatSize(item.size)} (${item.size.toLocaleString('en')} bytes)` : ''),
	);
	if (item.sha256) {
		const hash = el('code', 'nc-view-hash', item.sha256);
		facts.append(fact('SHA-256', hash, item.sha256));
	} else {
		facts.append(fact('SHA-256', ''));
	}
	const link = el('code', 'nc-view-url', item.url);
	facts.append(fact('Link', link, item.url));
	what.append(facts);
};

const renderAct = (item: ViewerItem): void => {
	act.replaceChildren();
	const report = item.sha256 && !item.own ? reportForm(item) : null;
	if (report) act.append(report);

	const open = el('a', 'nc-button nc-button-primary nc-view-open');
	open.href = item.url;
	open.target = '_blank';
	open.rel = 'noopener';
	open.append(icon('external'), el('span', '', 'Open original'));

	const quiet = el('div', 'nc-view-quiet');
	const copyLink = iconButton('nc-view-action', 'Copy link', 'link', 'Copy link');
	copyLink.addEventListener('click', () => copyTo(copyLink, item.url));
	quiet.append(copyLink);
	if (item.sha256) {
		const copyHash = iconButton('nc-view-action', 'Copy hash', 'copy', 'Copy hash');
		copyHash.addEventListener('click', () => copyTo(copyHash, item.sha256));
		quiet.append(copyHash);
	}
	const download = el('a', 'nc-view-action');
	download.href = item.url;
	download.setAttribute('download', '');
	download.append(icon('download'), el('span', '', 'Download'));
	quiet.append(download);

	const own = ownActions(item);

	const foot = el('div', 'nc-view-foot');
	if (report) {
		const toggle = iconButton('nc-view-report-toggle', 'Report this file', 'flag', 'Report');
		toggle.addEventListener('click', () => { report.hidden = !report.hidden; if (!report.hidden) report.querySelector('select')?.focus(); });
		foot.append(toggle);
	} else {
		foot.append(el('span'));
	}
	const keys = el('span', 'nc-view-keys');
	keys.append(el('kbd', '', '←'), el('kbd', '', '→'), document.createTextNode(' browse  '), el('kbd', '', 'Esc'), document.createTextNode(' close'));
	foot.append(keys);

	act.append(open, quiet);
	if (own) act.append(own);
	act.append(foot);
};

// The owner's controls, when the page passed both handlers in the session.
const ownActions = (item: ViewerItem): HTMLElement | null => {
	const current = session;
	if (!item.own || !current || !current.setHidden || !current.remove) return null;
	const { setHidden, remove } = current;
	const box = el('div', 'nc-view-own');
	if (item.hidden) box.append(el('p', 'nc-view-own-note', 'Hidden from public listings. The link still works.'));
	const row = el('div', 'nc-view-quiet');
	const hide = iconButton('nc-view-action', item.hidden ? 'Show in public listings' : 'Hide from public listings', item.hidden ? 'eye' : 'eye-off', item.hidden ? 'Show' : 'Hide');
	const del = iconButton('nc-view-action nc-view-delete', 'Delete this file', 'trash', 'Delete');
	hide.addEventListener('click', async () => {
		hide.disabled = true;
		if (await setHidden(item, !item.hidden)) { show(viewing); act.querySelector<HTMLButtonElement>('.nc-view-own .nc-view-action')?.focus(); }
		else hide.disabled = false;
	});
	del.addEventListener('click', async () => {
		del.disabled = true;
		if (!(await remove(item))) { del.disabled = false; return; }
		// The next file slides into this place; none left, the viewer closes.
		const items = current.items();
		if (items.length == 0) dialog?.close();
		else show(Math.min(viewing, items.length - 1));
	});
	row.append(hide, del);
	box.append(row);
	return box;
};

const show = (index: number): void => {
	if (!dialog || !session) return;
	const items = session.items();
	const item = items[index];
	if (!item) return;
	viewing = index;
	const done = session.exhausted ? session.exhausted() : true;

	renderStage(item);
	position.textContent = `${(index + 1).toLocaleString('en')} / ${items.length.toLocaleString('en')}${done ? '' : '+'}`;
	renderWho(item);
	renderWhat(item);
	renderAct(item);

	prev.disabled = index <= 0;
	next.disabled = index >= items.length - 1 && done;
	if (!dialog.open) dialog.showModal();

	// Near the end of what is loaded: ask for more so "next" keeps working.
	if (index >= items.length - 3 && !done) session.more?.();
};

const step = (delta: number): void => {
	if (!session) return;
	const target = viewing + delta;
	if (target < 0 || target >= session.items().length) return;
	show(target);
};

const build = (): void => {
	dialog = el('dialog', 'nc-view');
	dialog.setAttribute('aria-label', 'File viewer');

	const left = el('div', 'nc-view-left');
	stage = el('div', 'nc-view-stage');
	prev = iconButton('nc-view-nav nc-view-prev', 'Previous file', 'chevron-left');
	next = iconButton('nc-view-nav nc-view-next', 'Next file', 'chevron-right');
	left.append(stage, prev, next);

	const side = el('aside', 'nc-view-side');
	const head = el('div', 'nc-view-head');
	position = el('span', 'nc-view-position');
	const close = iconButton('nc-view-close', 'Close', 'x');
	head.append(position, close);
	who = el('div', 'nc-view-who');
	what = el('div', 'nc-view-what');
	act = el('div', 'nc-view-act');
	side.append(head, who, what, act);

	dialog.append(left, side);
	document.body.append(dialog);

	prev.addEventListener('click', () => step(-1));
	next.addEventListener('click', () => step(1));
	close.addEventListener('click', () => dialog?.close());
	dialog.addEventListener('close', () => { clearStage(); viewing = -1; });
	// A click on the backdrop (the dialog box itself, outside its content) closes.
	dialog.addEventListener('click', event => { if (event.target == dialog) dialog?.close(); });
	dialog.addEventListener('keydown', event => {
		if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement) return;
		if (event.key == 'ArrowLeft') { event.preventDefault(); step(-1); }
		if (event.key == 'ArrowRight') { event.preventDefault(); step(1); }
	});
};

/**
 * Opens the viewer on one file of a list.
 */
const openViewer = (current: ViewerSession, index: number): void => {
	if (!dialog) build();
	session = current;
	show(index);
};

export { openViewer, extOf, formatSize, IMAGE_EXT, VIDEO_EXT, AUDIO_EXT };
export type { ViewerItem, ViewerSession };
