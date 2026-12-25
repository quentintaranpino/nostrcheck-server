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
import { loadProfiles } from './profiles.js';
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
	// Own file: its private tags.
	tags?: string[];
}

interface ViewerSession {
	items: () => ViewerItem[];
	// Asked for more when the viewer gets close to the end of the list.
	more?: () => void;
	// Whether there is nothing left to load; without it the list is complete.
	exhausted?: () => boolean;
	// One page of a longer list: what comes before it, how many there are in
	// all, and how to turn to the next (1) or previous (-1) page.
	offset?: () => number;
	total?: () => number;
	turn?: (delta: number) => Promise<boolean>;
	// Own files: hide / show and delete from the viewer. Each resolves to
	// whether it was done (the page confirms a delete), and the list it
	// hands back from items() already reflects it.
	setHidden?: (item: ViewerItem, hidden: boolean) => Promise<boolean>;
	remove?: (item: ViewerItem) => Promise<boolean>;
	// Own files: add or remove a private tag, and the ones already in use to
	// suggest. Resolves to what went wrong, empty when it was saved.
	setTag?: (item: ViewerItem, tag: string, add: boolean) => Promise<string>;
	knownTags?: () => string[];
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
let closer: HTMLButtonElement;
let turning = false;
// Grows with every file shown: a late answer for the previous one is dropped.
let showing = 0;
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

const renderWho = (item: ViewerItem, name = '', picture = ''): void => {
	who.replaceChildren();
	if (!item.pubkey) {
		who.append(el('p', 'nc-view-anon', 'Uploaded anonymously.'));
		return;
	}
	const npub = npubOf(item.pubkey);
	const short = npub ? npub.slice(0, 14) + '…' + npub.slice(-6) : item.pubkey.slice(0, 16) + '…';
	const link = el('a', 'nc-view-uploader');
	link.href = `/u/${item.pubkey}`;
	const avatar = el('span', 'nc-view-avatar');
	avatar.append(robotNode(item.pubkey));
	if (picture) {
		const img = el('img');
		img.src = picture; img.alt = ''; img.referrerPolicy = 'no-referrer';
		img.addEventListener('error', () => img.remove());
		avatar.append(img);
	}
	const text = el('span', 'nc-view-uploader-text');
	text.append(name ? el('span', 'nc-nv-name', name) : el('span', 'nc-view-uploader-label', 'Uploaded by'), el('span', 'nc-view-npub', short));
	link.append(avatar, text);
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
	const tags = tagEditor(item);
	if (tags) what.append(tags);
	what.append(facts);
};

// The owner's tags on the file: each with its remove button, and a field to add more.
const tagEditor = (item: ViewerItem): HTMLElement | null => {
	const current = session;
	if (!item.own || !current?.setTag) return null;
	const { setTag } = current;
	const box = el('div', 'nc-view-tags');
	const list = el('ul', 'nc-view-taglist');
	list.setAttribute('aria-label', 'Your tags');
	const note = el('p', 'nc-view-tagnote');
	note.setAttribute('aria-live', 'polite');
	const form = el('form', 'nc-view-tagform');
	const input = el('input', 'nc-input');
	input.type = 'text';
	input.maxLength = 200;
	input.placeholder = 'Add a tag';
	input.setAttribute('aria-label', 'Add a tag, only you see it');
	input.autocomplete = 'off';
	input.enterKeyHint = 'done';
	input.setAttribute('list', 'nc-view-tagoptions');
	const options = el('datalist');
	options.id = 'nc-view-tagoptions';
	const add = el('button', 'nc-button nc-button-small', 'Add');
	add.type = 'submit';
	const change = async (tag: string, on: boolean): Promise<void> => {
		add.disabled = true;
		const problem = await setTag(item, tag, on);
		add.disabled = false;
		const now = current.items().find(i => i.sha256 == item.sha256);
		if (now) item.tags = now.tags;
		paint();
		note.textContent = problem || 'Only you see your tags.';
		if (!problem && on) input.value = '';
		input.focus();
	};
	const paint = (): void => {
		const tags = item.tags || [];
		list.hidden = tags.length == 0;
		list.replaceChildren(...tags.map(tag => {
			const li = el('li', 'nc-view-tag', tag);
			const drop = iconButton('nc-view-tagdrop', `Remove the tag ${tag}`, 'x');
			drop.addEventListener('click', () => { drop.disabled = true; change(tag, false); });
			li.append(drop);
			return li;
		}));
		options.replaceChildren(...(current.knownTags?.() || []).filter(tag => !tags.includes(tag)).map(tag => new Option(tag, tag)));
	};
	form.addEventListener('submit', event => { event.preventDefault(); if (input.value.trim() && !add.disabled) change(input.value, true); });
	form.append(input, options, add);
	note.textContent = 'Only you see your tags.';
	paint();
	box.append(list, form, note);
	return box;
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
	const place = (session.offset?.() || 0) + index;
	const total = session.total?.() || items.length;

	renderStage(item);
	position.textContent = `${(place + 1).toLocaleString('en')} / ${total.toLocaleString('en')}${done ? '' : '+'}`;
	renderWho(item);
	const shown = ++showing;
	if (item.pubkey) loadProfiles([item.pubkey], (_hex, profile) => { if (shown == showing) renderWho(item, profile.name, profile.picture); });
	renderWhat(item);
	renderAct(item);

	prev.disabled = place <= 0;
	next.disabled = place >= total - 1 && done;
	if (!dialog.open) { dialog.showModal(); closer.focus(); }

	// Near the end of what is loaded: ask for more so "next" keeps working.
	if (index >= items.length - 3 && !done) session.more?.();
};

const step = (delta: number): void => {
	if (!session) return;
	const target = viewing + delta;
	if (target >= 0 && target < session.items().length) { show(target); return; }
	const current = session;
	const place = (current.offset?.() || 0) + target;
	if (!current.turn || turning || place < 0 || place >= (current.total?.() || 0)) return;
	turning = true;
	current.turn(delta).then(ok => { if (ok && dialog?.open) show(delta > 0 ? 0 : current.items().length - 1); }).finally(() => { turning = false; });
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
	closer = iconButton('nc-view-close', 'Close', 'x');
	head.append(position, closer);
	who = el('div', 'nc-view-who');
	what = el('div', 'nc-view-what');
	act = el('div', 'nc-view-act');
	side.append(head, who, what, act);

	dialog.append(left, side);
	document.body.append(dialog);

	prev.addEventListener('click', () => step(-1));
	next.addEventListener('click', () => step(1));
	closer.addEventListener('click', () => dialog?.close());
	// A swipe on the file steps like the arrows. Not on what is itself dragged or scrolled.
	let from: { x: number, y: number } | null = null;
	stage.addEventListener('touchstart', event => {
		const touch = event.touches[0];
		from = event.touches.length == 1 && !(event.target as Element).closest('.nc-fp, audio') ? { x: touch.clientX, y: touch.clientY } : null;
	}, { passive: true });
	stage.addEventListener('touchend', event => {
		if (!from) return;
		const dx = event.changedTouches[0].clientX - from.x;
		const dy = event.changedTouches[0].clientY - from.y;
		from = null;
		if (Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1);
	}, { passive: true });
	dialog.addEventListener('close', () => { clearStage(); viewing = -1; });
	// A click on the backdrop (the dialog box itself, outside its content) closes.
	dialog.addEventListener('click', event => { if (event.target == dialog) dialog?.close(); });
	dialog.addEventListener('keydown', event => {
		if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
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
