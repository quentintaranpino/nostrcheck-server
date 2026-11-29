/**
 * Public gallery. Same engine as the legacy component (virtual scroll, keyset
 * cursor, blurhash placeholders, one shared video observer) with the v8 skin
 * and a native <dialog> viewer instead of the Bootstrap media modal.
 *
 * Only ~60 tiles live in the DOM at any time: the wrapper takes the full
 * virtual height and the grid inside is translated to the rows around the
 * viewport. The feed is >100k files on nostrcheck.me.
 *
 * Props: { source: 'public' | 'vanity', pubkey?: string }
 */
import { decode } from 'blurhash';
import type { Mount } from '../index.js';

interface ListFile {
	fileid?: number;
	pubkey?: string;
	tags?: string[][];
	created_at?: number;
	[key: string]: unknown;
}

interface Item {
	id: number;
	url: string;
	mime: string;
	ext: string;
	sha256: string;
	size: number;
	dim: string;
	blurhash: string;
	pubkey: string;
	created: number;
}

const GAP = 4;
const MIN_TILE = 220;
const PAGE_SIZE = 60;
const BUFFER_ROWS = 3;
const IMAGE_EXT = ['webp', 'gif', 'jpg', 'jpeg', 'png', 'avif'];
const VIDEO_EXT = ['mp4', 'mov', 'webm'];
const AUDIO_EXT = ['mp3', 'wav', 'ogg', 'm4a', 'flac'];

const tag = (file: ListFile, key: string): string => {
	const found = (file.tags || []).find(t => t[0] == key);
	return found ? String(found[1] ?? '') : String(file[key] ?? '');
};

const toItem = (file: ListFile): Item | null => {
	const url = tag(file, 'url');
	if (!url) return null;
	const path = url.split('?')[0];
	return {
		id: Number(file.fileid) || 0,
		url,
		mime: tag(file, 'm'),
		ext: (path.split('.').pop() || '').toLowerCase(),
		sha256: tag(file, 'ox') || tag(file, 'x'),
		size: Number(tag(file, 'size')) || 0,
		dim: tag(file, 'dim'),
		blurhash: tag(file, 'blurhash'),
		pubkey: String(file.pubkey || ''),
		created: Number(file.created_at) || 0,
	};
};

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

const paintBlurhash = (canvas: HTMLCanvasElement, hash: string): void => {
	try {
		const pixels = decode(hash, 32, 32);
		const ctx = canvas.getContext('2d');
		if (!ctx) return;
		const data = ctx.createImageData(32, 32);
		data.data.set(pixels);
		ctx.putImageData(data, 0, 0);
	} catch { /* the placeholder stays the surface colour */ }
};

const mount: Mount = (root, props) => {

	const source = props.source == 'vanity' && typeof props.pubkey == 'string' ? 'vanity' : 'public';
	const pubkey = typeof props.pubkey == 'string' ? props.pubkey : '';

	const state = {
		items: [] as Item[],
		cursor: null as number | null,
		loading: false,
		exhausted: false,
		failed: false,
		cols: 4,
		tile: 220,
		range: { start: -1, end: -1 },
		scheduled: false,
		aborter: null as AbortController | null,
		viewing: -1,
	};

	// ── Skeleton ──────────────────────────────────────────────
	const wrapper = el('div', 'nc-gal-wrapper');
	const grid = el('div', 'nc-gal-grid');
	grid.setAttribute('role', 'list');
	wrapper.append(grid);
	const status = el('div', 'nc-gal-status');
	status.setAttribute('aria-live', 'polite');
	root.append(wrapper, status);

	const setStatus = (kind: '' | 'loading' | 'empty' | 'error' | 'end'): void => {
		status.replaceChildren();
		status.dataset.kind = kind;
		if (kind == 'loading') status.append(el('span', 'nc-gal-spinner'), el('span', '', 'Loading files…'));
		if (kind == 'empty') status.append(el('p', '', 'No public files yet.'));
		if (kind == 'end' && state.items.length > PAGE_SIZE) status.append(el('p', '', `That's all ${state.items.length.toLocaleString('en')} files.`));
		if (kind == 'error') {
			status.append(el('p', '', 'The files could not be loaded.'));
			const retry = el('button', 'nc-button', 'Try again');
			retry.type = 'button';
			retry.addEventListener('click', () => { state.failed = false; loadNextPage(); });
			status.append(retry);
		}
	};

	// One observer for every video tile: attaches src on first sight, plays
	// while visible, pauses otherwise.
	const videos = new IntersectionObserver(entries => {
		for (const entry of entries) {
			const video = entry.target as HTMLVideoElement;
			if (entry.isIntersecting) {
				if (!video.src && video.dataset.src) video.src = video.dataset.src;
				video.play().catch(() => undefined);
			} else {
				video.pause();
			}
		}
	}, { rootMargin: '200px', threshold: 0.1 });

	// ── Layout ────────────────────────────────────────────────
	const measure = (): void => {
		const width = wrapper.clientWidth;
		if (width <= 0) return;
		state.cols = Math.max(2, Math.floor((width + GAP) / (MIN_TILE + GAP)));
		state.tile = Math.floor((width - (state.cols - 1) * GAP) / state.cols);
		grid.style.setProperty('--cols', String(state.cols));
	};

	const createTile = (item: Item, index: number): HTMLElement => {
		const tile = el('button', 'nc-gal-tile');
		tile.type = 'button';
		tile.dataset.index = String(index);
		tile.setAttribute('role', 'listitem');
		tile.setAttribute('aria-label', `${item.ext.toUpperCase() || 'File'}${item.size ? ', ' + formatSize(item.size) : ''}`);

		if (item.blurhash) {
			const canvas = el('canvas', 'nc-gal-blur');
			canvas.width = 32;
			canvas.height = 32;
			canvas.setAttribute('aria-hidden', 'true');
			paintBlurhash(canvas, item.blurhash);
			tile.append(canvas);
		}

		if (IMAGE_EXT.includes(item.ext)) {
			const img = el('img');
			img.alt = '';
			img.loading = 'lazy';
			img.decoding = 'async';
			// The smallest server thumbnail that still covers the tile.
			const needed = state.tile * (window.devicePixelRatio || 1);
			const width = needed <= 200 ? 200 : needed <= 400 ? 400 : 800;
			img.src = item.url + (item.url.includes('?') ? '&' : '?') + 'w=' + width;
			// A cached image has already loaded and won't fire load again: mark it
			// now, or every remount during scroll would fade in and flash.
			if (img.complete && img.naturalWidth > 0) img.classList.add('is-loaded');
			else img.addEventListener('load', () => img.classList.add('is-loaded'), { once: true });
			img.addEventListener('error', () => img.remove(), { once: true });
			tile.append(img);
		} else if (VIDEO_EXT.includes(item.ext)) {
			const video = el('video');
			video.dataset.src = item.url;
			video.preload = 'metadata';
			video.muted = true;
			video.loop = true;
			video.playsInline = true;
			video.addEventListener('loadeddata', () => video.classList.add('is-loaded'), { once: true });
			tile.append(video, el('span', 'nc-gal-kind', 'Video'));
			videos.observe(video);
		} else {
			tile.append(el('span', 'nc-gal-ext', AUDIO_EXT.includes(item.ext) ? 'Audio' : '.' + (item.ext || 'file')));
		}
		return tile;
	};

	const render = (): void => {
		if (state.items.length == 0) {
			grid.replaceChildren();
			wrapper.style.height = '0px';
			return;
		}
		const rowH = state.tile + GAP;
		const rows = Math.ceil(state.items.length / state.cols);
		wrapper.style.height = rows * rowH - GAP + 'px';

		const top = wrapper.getBoundingClientRect().top + window.scrollY;
		const firstVisible = Math.max(0, Math.floor((window.scrollY - top) / rowH));
		const lastVisible = Math.max(0, Math.ceil((window.scrollY + window.innerHeight - top) / rowH));
		const startRow = Math.max(0, firstVisible - BUFFER_ROWS);
		const endRow = Math.min(rows - 1, lastVisible + BUFFER_ROWS);
		const start = startRow * state.cols;
		const end = Math.min(state.items.length, (endRow + 1) * state.cols);

		if (state.range.start != start || state.range.end != end) {
			videos.disconnect();
			const fragment = document.createDocumentFragment();
			for (let i = start; i < end; i++) fragment.append(createTile(state.items[i], i));
			grid.replaceChildren(fragment);
			grid.style.transform = `translateY(${startRow * rowH}px)`;
			state.range = { start, end };
		}

		if (lastVisible >= rows - 5) loadNextPage();
	};

	const schedule = (): void => {
		if (state.scheduled) return;
		state.scheduled = true;
		requestAnimationFrame(() => { state.scheduled = false; render(); });
	};

	// ── Data ──────────────────────────────────────────────────
	const loadNextPage = async (): Promise<void> => {
		if (state.loading || state.exhausted || state.failed) return;
		state.loading = true;
		setStatus('loading');

		const params = new URLSearchParams({ limit: String(PAGE_SIZE), count: String(PAGE_SIZE) });
		if (state.cursor != null) params.set('before', String(state.cursor));
		const url = source == 'vanity' ? `/api/v2/media/vanity/${pubkey}?${params}` : `/api/v2/media/listpublic?${params}`;

		state.aborter = new AbortController();
		let files: ListFile[] = [];
		try {
			const response = await fetch(url, { credentials: 'omit', signal: state.aborter.signal });
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const payload = await response.json();
			files = Array.isArray(payload) ? payload : (payload.files || []);
		} catch (error) {
			state.loading = false;
			if ((error as Error).name == 'AbortError') return;
			state.failed = true;
			setStatus('error');
			return;
		}

		const items = files.map(toItem).filter((item): item is Item => item != null);
		state.items.push(...items);

		// Keyset: the next page starts below the smallest id seen. No progress
		// means the end, whatever the page size says.
		const ids = files.map(file => Number(file.fileid)).filter(id => Number.isFinite(id) && id > 0);
		const min = ids.length ? Math.min(...ids) : null;
		if (min == null || (state.cursor != null && min >= state.cursor) || files.length < PAGE_SIZE) state.exhausted = true;
		if (min != null) state.cursor = min;

		state.loading = false;
		setStatus(state.items.length == 0 ? 'empty' : state.exhausted ? 'end' : '');
		state.range = { start: -1, end: -1 };
		render();
	};

	// ── Viewer ────────────────────────────────────────────────
	const dialog = el('dialog', 'nc-gal-viewer');
	dialog.setAttribute('aria-label', 'File viewer');
	const stage = el('div', 'nc-gal-stage');
	const side = el('aside', 'nc-gal-side');
	const close = el('button', 'nc-gal-close');
	close.type = 'button';
	close.setAttribute('aria-label', 'Close');
	close.textContent = '×';
	const prev = el('button', 'nc-gal-nav nc-gal-prev');
	prev.type = 'button';
	prev.setAttribute('aria-label', 'Previous file');
	prev.textContent = '‹';
	const next = el('button', 'nc-gal-nav nc-gal-next');
	next.type = 'button';
	next.setAttribute('aria-label', 'Next file');
	next.textContent = '›';
	dialog.append(stage, side, prev, next, close);
	document.body.append(dialog);

	const detail = (label: string, value: string, mono = false): HTMLElement => {
		const row = el('div', 'nc-gal-detail');
		row.append(el('dt', '', label), el('dd', mono ? 'nc-mono' : '', value));
		return row;
	};

	const copy = async (button: HTMLButtonElement, text: string): Promise<void> => {
		const label = button.textContent;
		try { await navigator.clipboard.writeText(text); button.textContent = 'Copied'; } catch { button.textContent = 'Copy failed'; }
		setTimeout(() => { button.textContent = label; }, 1500);
	};

	const reportForm = (item: Item): HTMLElement => {
		const form = el('form', 'nc-gal-report');
		form.hidden = true;
		const legend = el('p', 'nc-gal-report-title', 'Report this file');
		const note = el('p', 'nc-gal-report-note', 'Reports are NIP-56 events signed with your Nostr key (needs a NIP-07 extension). A CSAM report hides the file at once.');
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
		form.append(legend, note, select, reason, send, feedback);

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
		const item = state.items[index];
		if (!item) return;
		state.viewing = index;

		stage.replaceChildren();
		if (IMAGE_EXT.includes(item.ext)) {
			const img = el('img');
			img.alt = '';
			img.src = item.url;
			stage.append(img);
		} else if (VIDEO_EXT.includes(item.ext)) {
			const video = el('video');
			video.src = item.url;
			video.controls = true;
			video.autoplay = true;
			video.playsInline = true;
			stage.append(video);
		} else if (AUDIO_EXT.includes(item.ext)) {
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
			toggle.addEventListener('click', () => { report.hidden = !report.hidden; toggle.hidden = true; });
			side.append(toggle, report);
		}

		prev.disabled = index <= 0;
		next.disabled = index >= state.items.length - 1 && state.exhausted;
		if (!dialog.open) dialog.showModal();

		// Close to the end of what's loaded: fetch more so "next" keeps working.
		if (index >= state.items.length - 3) loadNextPage();
	};

	const step = (delta: number): void => {
		const target = state.viewing + delta;
		if (target < 0 || target >= state.items.length) return;
		show(target);
	};

	prev.addEventListener('click', () => step(-1));
	next.addEventListener('click', () => step(1));
	close.addEventListener('click', () => dialog.close());
	dialog.addEventListener('close', () => { stage.replaceChildren(); state.viewing = -1; });
	// A click on the backdrop (the dialog box itself, outside its content) closes.
	dialog.addEventListener('click', event => { if (event.target == dialog) dialog.close(); });
	dialog.addEventListener('keydown', event => {
		if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement) return;
		if (event.key == 'ArrowLeft') { event.preventDefault(); step(-1); }
		if (event.key == 'ArrowRight') { event.preventDefault(); step(1); }
	});

	grid.addEventListener('click', event => {
		const tile = (event.target as Element).closest<HTMLElement>('.nc-gal-tile');
		if (tile) show(Number(tile.dataset.index));
	});

	// ── Start ─────────────────────────────────────────────────
	measure();
	window.addEventListener('scroll', schedule, { passive: true });
	let resizeTimer = 0;
	window.addEventListener('resize', () => {
		clearTimeout(resizeTimer);
		resizeTimer = window.setTimeout(() => { measure(); state.range = { start: -1, end: -1 }; render(); }, 100);
	});
	loadNextPage();
};

export { mount };
