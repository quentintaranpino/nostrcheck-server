/**
 * Upload page (/media). Same protocol as the legacy components/uploader.ejs:
 *  1. each file is hashed (sha256) as it is added;
 *  2. HEAD /api/v2/media/upload with a Blossom (kind 24242) authorization says
 *     whether the server takes it and what it costs: 2xx free, 402 with an
 *     invoice in X-Lightning / X-Lightning-amount, anything else refused
 *     (X-Reason). X-Content-Transform tells it whether the file will be resized;
 *  3. a due invoice is paid in a dialog (QR, wallet link, polled every 3 s);
 *     the preimage goes back in X-Lightning on the upload;
 *  4. resize on: NIP-96 POST /api/v2/media (NIP-98, kind 27235, payload = hash),
 *     then the processing_url is polled until it's done. Resize off: Blossom
 *     PUT /api/v2/media/upload with the raw file.
 * On the cdn. host the same endpoints live at /upload and /.
 * Every finished file fires a `fileUploaded` event on document, as before.
 */

import { drawInvoice } from '../lib/qr.js';

interface NostrSigner {
	getPublicKey: () => Promise<string>;
	signEvent: (event: { kind: number, created_at: number, tags: string[][], content: string }) => Promise<unknown>;
}
declare global { interface Window { nostr?: NostrSigner } }

type PriceState = 'checking' | 'free' | 'due' | 'paid' | 'failed';
type RunState = 'idle' | 'uploading' | 'done' | 'failed';

interface Item {
	id: number;
	file: File;
	type: string;
	hash: string;
	transform: boolean;
	resizable: boolean;
	price: PriceState;
	sats: number;
	invoice: string;
	preimage: string;
	run: RunState;
	url: string;
	reason: string;
	row: HTMLTableRowElement;
}

const MIME: Record<string, string> = {
	jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', svg: 'image/svg+xml',
	mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac',
	pdf: 'application/pdf', stl: 'model/stl', glb: 'model/gltf-binary', gltf: 'model/gltf+json', zip: 'application/zip', txt: 'text/plain', md: 'text/markdown', json: 'application/json',
};

const onCdn = (): boolean => window.location.hostname.includes('cdn');
const blossomUrl = (): string => onCdn() ? '/upload' : '/api/v2/media/upload';
const nip96Url = (): string => onCdn() ? '/' : '/api/v2/media';
// What the NIP-98 "u" tag has to say for the NIP-96 endpoint.
const nip96Absolute = (): string => `${window.location.protocol}//${window.location.hostname}${onCdn() ? '/api/v2/media/' : '/api/v2/media'}`;

const el = <K extends keyof HTMLElementTagNameMap>(name: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
	const node = document.createElement(name);
	if (className) node.className = className;
	if (text) node.textContent = text;
	return node;
};

const formatSize = (bytes: number): string => {
	if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(1) + ' GB';
	if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
	return Math.max(1, Math.round(bytes / 1024)) + ' KB';
};

const sha256 = async (file: File): Promise<string> => {
	const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
	return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
};

// Long videos take their time.
const PROCESSING_LIMIT = 30 * 60 * 1000;

const now = (): number => Math.floor(Date.now() / 1000);

// Signs with the browser extension and returns the value for "Authorization: Nostr …".
const sign = async (kind: number, tags: string[][], content: string): Promise<string> => {
	if (!window.nostr) throw new Error('No Nostr browser extension found');
	await window.nostr.getPublicKey();
	const signed = await window.nostr.signEvent({ kind, created_at: now(), tags, content });
	return btoa(JSON.stringify(signed));
};

const blossomAuth = (hash: string): Promise<string> =>
	sign(24242, [['t', 'upload'], ['x', hash], ['expiration', String(now() + 3600)]], 'Blossom authorization event for file upload');

const NO_SIGNER = 'Files are signed with a Nostr browser extension, and this browser has none.';

const initUpload = (): void => {
	const root = document.querySelector<HTMLElement>('[data-upload]');
	if (!root) return;
	const loggedIn = root.dataset.loggedIn == '1';
	const drop = root.querySelector<HTMLElement>('[data-up-drop]');
	const input = root.querySelector<HTMLInputElement>('[data-up-input]');
	const queue = root.querySelector<HTMLElement>('[data-up-queue]');
	const rows = root.querySelector<HTMLElement>('[data-up-rows]');
	const start = root.querySelector<HTMLButtonElement>('[data-up-start]');
	const status = root.querySelector<HTMLElement>('[data-up-status]');
	if (!drop || !input || !queue || !rows || !start || !status) return;

	const items: Item[] = [];
	let counter = 0;
	let busy = false;

	const say = (text: string, error = false): void => {
		status.textContent = text;
		if (error) status.dataset.state = 'error';
		else delete status.dataset.state;
	};

	const ready = (item: Item): boolean => item.run == 'idle' && (item.price == 'free' || item.price == 'paid');
	const refreshStart = (): void => { start.disabled = busy || !items.some(ready); };

	// ── One row per file ───────────────────────────────────────
	const paint = (item: Item): void => {
		const row = item.row;
		row.replaceChildren();
		row.toggleAttribute('data-rejected', item.price == 'failed');

		const name = el('td', 'nc-up-name');
		if (item.url) {
			const link = el('a', '', item.url);
			link.href = item.url;
			link.target = '_blank';
			link.rel = 'noopener noreferrer';
			name.append(link);
		} else {
			const label = el('span', '', item.file.name);
			label.title = item.file.name;
			name.append(label);
			// Why, in words: a tooltip never reaches a phone or a keyboard.
			if (item.reason && (item.price == 'failed' || item.run == 'failed')) name.append(el('span', 'nc-up-reason', item.reason));
		}

		const size = el('td', 'nc-up-size', formatSize(item.file.size));

		const resize = el('td', 'nc-up-resize');
		const label = el('label');
		const box = el('input');
		box.type = 'checkbox';
		box.checked = item.transform;
		box.disabled = !item.resizable || item.run != 'idle' || item.price == 'checking' || item.price == 'paid';
		box.addEventListener('change', () => {
			item.transform = box.checked;
			check(item);
		});
		label.append(box, el('span', '', 'Resize'));
		resize.append(label);

		const price = el('td', 'nc-up-price');
		price.dataset.state = item.price;
		if (item.price == 'checking') price.textContent = 'Checking…';
		else if (item.price == 'free') price.textContent = 'Free';
		else if (item.price == 'paid') price.textContent = `${item.sats.toLocaleString('en')} sats, paid`;
		else if (item.price == 'failed') price.textContent = !window.nostr ? 'Not signed' : item.reason ? 'Refused' : 'Failed';
		else {
			price.textContent = `${item.sats.toLocaleString('en')} sats`;
			const pay = el('button', 'nc-button nc-button-small', 'Pay');
			pay.type = 'button';
			pay.addEventListener('click', () => payFor(item));
			price.append(pay);
		}

		const state = el('td', 'nc-up-state');
		state.dataset.state = item.run;
		if (item.run == 'uploading') state.textContent = item.reason || 'Uploading…';
		else if (item.run == 'done') {
			const copy = el('button', 'nc-button nc-button-small', 'Copy link');
			copy.type = 'button';
			copy.addEventListener('click', async () => {
				try { await navigator.clipboard.writeText(item.url); copy.textContent = 'Copied'; } catch { copy.textContent = 'Copy failed'; }
				window.setTimeout(() => { copy.textContent = 'Copy link'; }, 1600);
			});
			state.append(copy);
		} else {
			if (item.run == 'failed') state.append(el('span', '', 'Failed '));
			if (item.run == 'failed' || item.price == 'failed') {
				const again = el('button', 'nc-button nc-button-small', 'Try again');
				again.type = 'button';
				again.addEventListener('click', () => { item.run = 'idle'; if (item.price == 'paid') { item.reason = ''; paint(item); } else check(item); });
				state.append(again);
			}
			const remove = el('button', 'nc-up-remove', '×');
			remove.type = 'button';
			remove.setAttribute('aria-label', `Remove ${item.file.name}`);
			remove.addEventListener('click', () => {
				items.splice(items.indexOf(item), 1);
				row.remove();
				if (items.length == 0) queue.hidden = true;
				refreshStart();
			});
			state.append(remove);
		}

		row.append(name, size, resize, price, state);
		refreshStart();
	};

	// ── What the server says about a file ──────────────────────
	const check = async (item: Item): Promise<void> => {
		item.price = 'checking';
		item.reason = '';
		paint(item);
		try {
			const auth = await blossomAuth(item.hash);
			const response = await fetch(blossomUrl(), {
				method: 'HEAD',
				headers: {
					'Authorization': 'Nostr ' + auth,
					'X-Content-Length': String(item.file.size),
					'X-Content-Type': item.type,
					'X-SHA-256': item.hash,
					// Not in BUD-06: tells the server whether the file will be resized.
					'X-Content-Transform': item.transform ? '1' : '0',
				},
			});
			if (response.ok) {
				item.price = 'free';
			} else if (response.status == 402) {
				item.price = 'due';
				item.invoice = response.headers.get('X-Lightning') || '';
				item.sats = Number(response.headers.get('X-Lightning-amount')) || 0;
			} else {
				item.price = 'failed';
				item.reason = response.headers.get('X-Reason') || `The server refused this file (${response.status})`;
			}
		} catch (error) {
			item.price = 'failed';
			item.reason = error instanceof Error ? error.message : String(error);
			if (!window.nostr) item.reason = NO_SIGNER;
		}
		paint(item);
	};

	const add = async (files: File[]): Promise<void> => {
		if (files.length == 0) return;
		queue.hidden = false;
		say('');
		for (const file of files) {
			if (items.some(i => i.file.name == file.name && i.file.size == file.size)) continue;
			const ext = (file.name.split('.').pop() || '').toLowerCase();
			const type = file.type || MIME[ext] || 'application/octet-stream';
			const resizable = type.startsWith('image/') || type.startsWith('video/');
			const item: Item = {
				id: counter++, file, type, hash: '', transform: resizable, resizable,
				price: 'checking', sats: 0, invoice: '', preimage: '', run: 'idle', url: '', reason: '',
				row: el('tr', 'nc-up-row'),
			};
			items.push(item);
			rows.append(item.row);
			paint(item);
			item.hash = await sha256(file);
			await check(item);
		}
	};

	// ── Lightning ──────────────────────────────────────────────
	const dialog = root.querySelector<HTMLDialogElement>('[data-up-pay]');
	const payFor = async (item: Item): Promise<void> => {
		if (!dialog || !item.invoice) return;
		const qr = dialog.querySelector<HTMLElement>('[data-up-pay-qr]');
		const amount = dialog.querySelector<HTMLElement>('[data-up-pay-amount]');
		const links = dialog.querySelector<HTMLElement>('[data-up-pay-links]');
		const open = dialog.querySelector<HTMLAnchorElement>('[data-up-pay-open]');
		const copy = dialog.querySelector<HTMLButtonElement>('[data-up-pay-copy]');
		const state = dialog.querySelector<HTMLElement>('[data-up-pay-state]');
		const close = dialog.querySelector<HTMLButtonElement>('[data-up-pay-close]');

		if (amount) amount.textContent = `${item.sats.toLocaleString('en')} sats`;
		if (open) open.href = `lightning:${item.invoice}`;
		if (links) links.hidden = false;
		if (state) { state.textContent = 'Waiting for payment…'; delete state.dataset.state; }
		if (qr) await drawInvoice(qr, item.invoice);
		if (copy) copy.onclick = async () => {
			try { await navigator.clipboard.writeText(item.invoice); copy.textContent = 'Copied'; } catch { copy.textContent = 'Copy failed'; }
			window.setTimeout(() => { copy.textContent = 'Copy invoice'; }, 1600);
		};
		if (close) close.onclick = () => dialog.close();

		let paid = false;
		const poll = window.setInterval(async () => {
			try {
				const response = await fetch(`/api/v2/payments/invoices/${encodeURIComponent(item.invoice)}`);
				const data = await response.json();
				if (data && data.invoice && data.invoice.isPaid == true) {
					paid = true;
					window.clearInterval(poll);
					item.preimage = String(data.invoice.preimage || '');
					if (qr) qr.hidden = true;
					if (links) links.hidden = true;
					if (state) { state.textContent = 'Paid. You can upload the file now.'; state.dataset.state = 'paid'; }
				}
			} catch { /* next tick tries again */ }
		}, 3000);

		dialog.addEventListener('close', () => {
			window.clearInterval(poll);
			if (paid) { item.price = 'paid'; paint(item); }
		}, { once: true });
		dialog.showModal();
	};

	// ── Upload ─────────────────────────────────────────────────
	const send = async (item: Item): Promise<void> => {
		item.run = 'uploading';
		item.reason = '';
		paint(item);
		try {
			const post = item.transform;
			const auth = post
				? await sign(27235, [['u', nip96Absolute()], ['method', 'POST'], ['payload', item.hash]], 'NIP98 authorization event for file upload')
				: await blossomAuth(item.hash);
			const headers: Record<string, string> = { 'Authorization': 'Nostr ' + auth };
			if (!post) headers['Content-Type'] = item.type;
			if (item.preimage) headers['X-Lightning'] = item.preimage;
			let body: BodyInit = item.file;
			if (post) {
				const form = new FormData();
				form.append('file', item.file);
				body = form;
			}

			const response = await fetch(post ? nip96Url() : blossomUrl(), { method: post ? 'POST' : 'PUT', headers, body });
			const data = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(data.message || response.headers.get('X-Reason') || `Upload failed (${response.status})`);

			// NIP-96 may answer before the file is processed: ask until it is.
			let processing = String(data.processing_url || '');
			if (processing) {
				const pollAuth = await sign(27235, [['u', processing], ['method', 'GET']], 'Authorization event for file upload status');
				const limit = Date.now() + PROCESSING_LIMIT;
				let missed = 0;
				while (processing) {
					await new Promise(resolve => window.setTimeout(resolve, 1000));
					if (Date.now() > limit) throw new Error('The server is still processing this file. Look for it later in your files.');
					let step: Response;
					try { step = await fetch(processing, { headers: { 'Authorization': 'Nostr ' + pollAuth } }); missed = 0; }
					catch { if (++missed > 10) throw new Error('Lost the connection while the server was processing the file.'); continue; }
					const info = await step.json().catch(() => ({}));
					if (info.status == 'processing') {
						item.reason = info.percentage ? `Processing ${info.percentage}%` : 'Processing…';
						paint(item);
					} else if (!step.ok || info.result === false || info.status == 'error') {
						throw new Error(info.description || info.message || `The server could not process this file (${step.status})`);
					} else {
						processing = '';
					}
				}
			}

			const tags: string[][] = data.nip94_event && Array.isArray(data.nip94_event.tags) ? data.nip94_event.tags : [];
			const url = (tags.find(t => t[0] == 'url') || [])[1] || data.url || '';
			if (!url) throw new Error('The server did not return a URL');
			item.url = url;
			item.run = 'done';
			paint(item);
			document.dispatchEvent(new CustomEvent('fileUploaded', { detail: { url, file: item.file, instance: 'cdn-' } }));
		} catch (error) {
			item.run = 'failed';
			item.reason = error instanceof Error ? error.message : String(error);
			paint(item);
			say(`${item.file.name}: ${item.reason}`, true);
		}
	};

	start.addEventListener('click', async () => {
		if (!window.nostr) { say(NO_SIGNER, true); return; }
		busy = true;
		refreshStart();
		say('');
		for (const item of items.filter(ready)) await send(item);
		busy = false;
		refreshStart();
		const done = items.filter(i => i.run == 'done').length;
		if (done && !root.querySelector('.nc-up-status[data-state="error"]')) say(`${done} ${done == 1 ? 'file' : 'files'} uploaded.`);
		if (!loggedIn && done) {
			root.querySelector<HTMLElement>('[data-up-guest]')?.setAttribute('hidden', '');
			root.querySelector<HTMLElement>('[data-up-after]')?.removeAttribute('hidden');
		}
	});

	// Said before anyone picks a file. Extensions add window.nostr a moment after the page loads.
	const noSigner = root.querySelector<HTMLElement>('[data-up-nosigner]');
	if (noSigner) window.setTimeout(() => { noSigner.hidden = !!window.nostr; }, 800);

	// ── Picking files ──────────────────────────────────────────
	input.addEventListener('change', () => {
		add(Array.from(input.files || []));
		input.value = '';
	});
	drop.addEventListener('dragover', event => { event.preventDefault(); drop.dataset.over = ''; });
	drop.addEventListener('dragleave', () => delete drop.dataset.over);
	drop.addEventListener('drop', event => {
		event.preventDefault();
		delete drop.dataset.over;
		add(Array.from(event.dataTransfer?.files || []));
	});
};

export { initUpload };
