/**
 * The media viewer: one native <dialog>, shared by every page that shows files
 * (gallery, home, later the profile). Large preview, arrow keys between the
 * files of the current list, details, copy link, open original and a signed
 * NIP-56 report.
 *
 * The caller hands a session: a function that returns the current list (it can
 * grow while the viewer is open) and, optionally, how to load more of it.
 */

interface ViewerItem {
	url: string;
	mime: string;
	ext: string;
	sha256: string;
	size: number;
	dim: string;
	pubkey: string;
	created: number;
}

interface ViewerSession {
	items: () => ViewerItem[];
	// Asked for more when the viewer gets close to the end of the list.
	more?: () => void;
	// Whether there is nothing left to load; without it the list is complete.
	exhausted?: () => boolean;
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

const el = <K extends keyof HTMLElementTagNameMap>(name: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
	const node = document.createElement(name);
	if (className) node.className = className;
	if (text) node.textContent = text;
	return node;
};

const button = (className: string, label: string, text: string): HTMLButtonElement => {
	const node = el('button', className, text);
	node.type = 'button';
	node.setAttribute('aria-label', label);
	return node;
};

// ── The dialog, built once ─────────────────────────────────────
let dialog: HTMLDialogElement | null = null;
let stage: HTMLElement;
let side: HTMLElement;
let prev: HTMLButtonElement;
let next: HTMLButtonElement;
let session: ViewerSession | null = null;
let viewing = -1;

const detail = (label: string, value: string, mono = false): HTMLElement => {
	const row = el('div', 'nc-gal-detail');
	row.append(el('dt', '', label), el('dd', mono ? 'nc-mono' : '', value));
	return row;
};

const copy = async (target: HTMLButtonElement, text: string): Promise<void> => {
	const label = target.textContent;
	try { await navigator.clipboard.writeText(text); target.textContent = 'Copied'; } catch { target.textContent = 'Copy failed'; }
	setTimeout(() => { target.textContent = label; }, 1500);
};

const reportForm = (item: ViewerItem): HTMLElement => {
	const form = el('form', 'nc-gal-report');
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
	const feedback = el('p', 'nc-gal-report-feedback');
	feedback.setAttribute('aria-live', 'polite');
	form.append(
		el('p', 'nc-gal-report-title', 'Report this file'),
		el('p', 'nc-gal-report-note', 'Reports are NIP-56 events signed with your Nostr key (needs a NIP-07 extension). A CSAM report hides the file at once.'),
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

const show = (index: number): void => {
	if (!dialog || !session) return;
	const items = session.items();
	const item = items[index];
	if (!item) return;
	viewing = index;

	// The mime type decides when there is one; the extension is the fallback.
	const kind = (prefix: string, exts: string[]): boolean => item.mime.startsWith(prefix) || exts.includes(item.ext);
	stage.replaceChildren();
	if (kind('image/', IMAGE_EXT)) {
		const img = el('img');
		img.alt = '';
		img.src = item.url;
		stage.append(img);
	} else if (kind('video/', VIDEO_EXT)) {
		const video = el('video');
		video.src = item.url;
		video.controls = true;
		video.autoplay = true;
		video.playsInline = true;
		stage.append(video);
	} else if (kind('audio/', AUDIO_EXT)) {
		const audio = el('audio');
		audio.src = item.url;
		audio.controls = true;
		stage.append(audio);
	} else {
		stage.append(el('p', 'nc-gal-noview', `No preview for .${item.ext || 'file'} files. Open it to download.`));
	}

	side.replaceChildren();
	const details = el('dl', 'nc-gal-details');
	details.append(detail('Type', item.mime || item.ext.toUpperCase()));
	if (item.size) details.append(detail('Size', formatSize(item.size)));
	if (item.dim && item.dim != '0x0') details.append(detail('Dimensions', item.dim.replace('x', ' × ')));
	if (item.created) details.append(detail('Uploaded', new Date(item.created * 1000).toLocaleDateString()));
	if (item.sha256) details.append(detail('SHA-256', item.sha256.slice(0, 16) + '…' + item.sha256.slice(-8), true));

	const actions = el('div', 'nc-gal-actions');
	const open = el('a', 'nc-button nc-button-primary', 'Open original');
	open.href = item.url;
	open.target = '_blank';
	open.rel = 'noopener';
	const copyLink = el('button', 'nc-button', 'Copy link');
	copyLink.type = 'button';
	copyLink.addEventListener('click', () => copy(copyLink, item.url));
	actions.append(open, copyLink);
	if (item.pubkey) {
		const uploader = el('a', 'nc-button', 'Uploader');
		uploader.href = `/api/v2/profile/${item.pubkey}`;
		actions.append(uploader);
	}
	side.append(details, actions);

	if (item.sha256) {
		const report = reportForm(item);
		const toggle = el('button', 'nc-gal-report-toggle', 'Report this file');
		toggle.type = 'button';
		toggle.addEventListener('click', () => { report.hidden = false; toggle.hidden = true; });
		side.append(toggle, report);
	}

	const done = session.exhausted ? session.exhausted() : true;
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
	dialog = el('dialog', 'nc-gal-viewer');
	dialog.setAttribute('aria-label', 'File viewer');
	stage = el('div', 'nc-gal-stage');
	side = el('aside', 'nc-gal-side');
	prev = button('nc-gal-nav nc-gal-prev', 'Previous file', '‹');
	next = button('nc-gal-nav nc-gal-next', 'Next file', '›');
	const close = button('nc-gal-close', 'Close', '×');
	dialog.append(stage, side, prev, next, close);
	document.body.append(dialog);

	prev.addEventListener('click', () => step(-1));
	next.addEventListener('click', () => step(1));
	close.addEventListener('click', () => dialog?.close());
	dialog.addEventListener('close', () => { stage.replaceChildren(); viewing = -1; });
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
