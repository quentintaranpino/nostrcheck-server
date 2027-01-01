/**
 * Upload page (/media), and the popup of the other pages (upload-popup.ts). How a file goes up:
 *  1. the files are hashed (sha256) as they are added, and one signature (kind
 *     24242, BUD-11) covers all of them, to ask and to upload;
 *  2. HEAD says whether the server takes each one and what it costs: 2xx free, 402
 *     with an invoice in X-Lightning / X-Lightning-amount, anything else refused
 *     (X-Reason). Keys with an address here get the price in X-Upload-Price
 *     instead, with what their balance has in X-Upload-Balance;
 *  3. those files are paid together from the balance: Upload asks first for one
 *     invoice with what it lacks (POST /api/v2/account/deposit). For the rest, each due
 *     invoice is paid in the same dialog (QR, wallet link, polled every 3 s)
 *     and its preimage goes back in X-Lightning on the upload;
 *  4. PUT with the raw file: /media when it is to be resized (BUD-05), /upload when
 *     it is to be kept as it is (BUD-02). A resized one is asked with "Prefer:
 *     respond-async", so a long video doesn't depend on one open request: the
 *     server answers 202 and the address in Location tells how it is going.
 * Every finished file fires a `fileUploaded` event on document, and the end of
 * each batch `uploadsFinished` with how many went up.
 */

import { copyButton } from '../lib/copy-button.js';
import { guardLeaving } from '../lib/leave-guard.js';
import { keptKey } from '../lib/kept-key.js';
import { hasOwnSigner, setOwnSigner, signer } from '../lib/nostr.js';
import { useBunker } from '../lib/use-bunker.js';
import { drawInvoice } from '../lib/qr.js';
import { sizeText } from '../../lib/frontend/size.js';


// balance: has a price, and Upload takes it from the balance.
type PriceState = 'checking' | 'free' | 'due' | 'balance' | 'paid' | 'failed';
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
	mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', weba: 'audio/webm', flac: 'audio/flac',
	pdf: 'application/pdf', stl: 'model/stl', glb: 'model/gltf-binary', gltf: 'model/gltf+json', zip: 'application/zip', txt: 'text/plain', md: 'text/markdown', json: 'application/json',
};

// The same paths on the main host and on cdn.
const endpointOf = (transform: boolean): string => transform ? '/media' : '/upload';

const el = <K extends keyof HTMLElementTagNameMap>(name: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
	const node = document.createElement(name);
	if (className) node.className = className;
	if (text) node.textContent = text;
	return node;
};

const sha256 = async (file: File): Promise<string> => {
	const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
	return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
};

// Long videos take their time.
const PROCESSING_LIMIT = 30 * 60 * 1000;
// How long a file waits for the server's limit of uploads per minute.
const LIMITED_FOR = 10 * 60 * 1000;

const now = (): number => Math.floor(Date.now() / 1000);

// The key signed in here, when this browser keeps it, or its bunker: on a phone there is no extension.
const useKeptKey = async (pubkey: string): Promise<void> => {
	if (pubkey == '' || hasOwnSigner()) return;
	const key = await keptKey(pubkey);
	if (key && !hasOwnSigner()) setOwnSigner({ getPublicKey: async () => key.pubkey, signEvent: async event => key.sign(event as Parameters<typeof key.sign>[0]) });
	if (!key) await useBunker(pubkey).catch(() => false);
};

// Signs with that key or the browser extension, and returns the value for "Authorization: Nostr …".
const sign = async (kind: number, tags: string[][], content: string): Promise<string> => {
	const nostr = signer();
	if (!nostr) throw new Error('No Nostr browser extension found');
	await nostr.getPublicKey();
	const signed = await nostr.signEvent({ kind, created_at: now(), tags, content });
	return btoa(JSON.stringify(signed));
};

// Files in one signature: it travels in a header, and those have a limit.
const SIGN_MOST = 60;
const SIGN_SECONDS = 3600;

const NO_SIGNER = 'Files are signed with a Nostr browser extension, and this browser has none.';

/**
 * Wires the form.
 * @param root - Where it is; the page's own when it isn't given.
 * @returns How to add files to the queue, null when there is no form.
 */
const initUpload = (root: HTMLElement | null = document.querySelector<HTMLElement>('[data-upload]')): ((files: File[]) => void) | null => {
	if (!root) return null;
	const loggedIn = root.dataset.loggedIn == '1';
	const drop = root.querySelector<HTMLElement>('[data-up-drop]');
	const input = root.querySelector<HTMLInputElement>('[data-up-input]');
	const queue = root.querySelector<HTMLElement>('[data-up-queue]');
	const rows = root.querySelector<HTMLElement>('[data-up-rows]');
	const start = root.querySelector<HTMLButtonElement>('[data-up-start]');
	const status = root.querySelector<HTMLElement>('[data-up-status]');
	if (!drop || !input || !queue || !rows || !start || !status) return null;

	const items: Item[] = [];
	let counter = 0;
	let busy = false;
	let balance = 0;

	const say = (text: string, error = false): void => {
		status.textContent = text;
		if (error) status.dataset.state = 'error';
		else delete status.dataset.state;
	};

	// ── One signature for the whole queue ──────────────────────
	let token = { value: '', covers: new Set<string>(), expires: 0 };
	let signing: Promise<void> = Promise.resolve();
	const authorize = async (item: Item): Promise<string> => {
		// One at a time: two files asking at once share what the first one gets signed.
		const before = signing;
		let release = (): void => undefined;
		signing = new Promise(resolve => { release = resolve; });
		await before;
		try {
			if (!token.covers.has(item.hash) || token.expires < now() + 300) {
				const others = items.filter(other => other != item && other.hash && other.run != 'done').map(other => other.hash);
				const hashes = [...new Set([item.hash, ...others])].slice(0, SIGN_MOST);
				const expires = now() + SIGN_SECONDS;
				const value = await sign(24242, [['t', 'upload'], ['t', 'media'], ...hashes.map(hash => ['x', hash]), ['expiration', String(expires)]], hashes.length == 1 ? 'Upload a file' : `Upload ${hashes.length} files`);
				token = { value, covers: new Set(hashes), expires };
			}
			return token.value;
		} finally { release(); }
	};

	const sats = (n: number): string => `${n.toLocaleString('en')} sats`;
	const total = root.querySelector<HTMLElement>('[data-up-total]');
	const startText = start.textContent || 'Upload';
	const ready = (item: Item): boolean => item.run == 'idle' && (item.price == 'free' || item.price == 'balance' || item.price == 'paid');
	const cost = (): number => items.filter(item => item.price == 'balance' && ready(item)).reduce((sum, item) => sum + item.sats, 0);
	// The button says what pressing it takes.
	const refreshStart = (): void => {
		start.disabled = busy || !items.some(ready);
		if (busy) return;
		const price = cost();
		const missing = Math.max(0, price - balance);
		start.textContent = missing ? `Pay ${sats(missing)} and upload` : startText;
		if (!total) return;
		total.hidden = price == 0;
		if (price == 0) { total.textContent = ''; return; }
		const paying = items.filter(item => item.price == 'balance' && ready(item)).length;
		total.textContent = `${paying} ${paying == 1 ? 'file costs' : 'files cost'} ${sats(price)}. ` + (missing ? `Your balance has ${sats(balance)}.` : `Taken from your balance of ${sats(balance)}.`);
	};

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

		const size = el('td', 'nc-up-size', sizeText(item.file.size));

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
		else if (item.price == 'balance') price.textContent = item.run == 'done' ? `${sats(item.sats)}, paid` : sats(item.sats);
		else if (item.price == 'paid') price.textContent = `${sats(item.sats)}, paid`;
		else if (item.price == 'failed') price.textContent = !signer() ? 'Not signed' : item.reason ? 'Refused' : 'Failed';
		else {
			price.textContent = sats(item.sats);
			const pay = el('button', 'nc-button nc-button-small', 'Pay');
			pay.type = 'button';
			pay.addEventListener('click', () => payFor(item));
			price.append(pay);
		}

		const state = el('td', 'nc-up-state');
		state.dataset.state = item.run;
		if (item.run == 'uploading') state.textContent = item.reason || 'Uploading…';
		else if (item.run == 'done') {
			state.append(copyButton(`Copy the link to ${item.file.name}`, item.url));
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
			const auth = await authorize(item);
			const response = await fetch(endpointOf(item.transform), {
				method: 'HEAD',
				headers: {
					'Authorization': 'Nostr ' + auth,
					'X-Content-Length': String(item.file.size),
					'X-Content-Type': item.type,
					'X-SHA-256': item.hash,
					// Not in BUD-06: the price alone, without an invoice for each file.
					'X-Upload-Quote': '1',
				},
			});
			if (response.ok) {
				item.sats = Number(response.headers.get('X-Upload-Price')) || 0;
				item.price = item.sats ? 'balance' : 'free';
				if (response.headers.has('X-Upload-Balance')) balance = Number(response.headers.get('X-Upload-Balance')) || 0;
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
			if (!signer()) item.reason = NO_SIGNER;
		}
		paint(item);
	};

	const add = async (files: File[]): Promise<void> => {
		if (files.length == 0) return;
		queue.hidden = false;
		say('');
		const added: Item[] = [];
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
			added.push(item);
		}
		// All of them before asking: the signature is one for the lot.
		for (const item of added) item.hash = await sha256(item.file);
		for (const item of added) if (items.includes(item)) await check(item);
	};

	// ── Lightning ──────────────────────────────────────────────
	const dialog = root.querySelector<HTMLDialogElement>('[data-up-pay]');
	// Shows an invoice until it is paid or closed. Gives its preimage, null when it wasn't paid.
	const askPayment = async (invoice: string, price: number, note: string): Promise<string | null> => {
		if (!dialog || !invoice) return null;
		const qr = dialog.querySelector<HTMLElement>('[data-up-pay-qr]');
		const amount = dialog.querySelector<HTMLElement>('[data-up-pay-amount]');
		const about = dialog.querySelector<HTMLElement>('[data-up-pay-note]');
		const open = dialog.querySelector<HTMLAnchorElement>('[data-up-pay-open]');
		const copy = dialog.querySelector<HTMLButtonElement>('[data-up-pay-copy]');
		const close = dialog.querySelector<HTMLButtonElement>('[data-up-pay-close]');

		if (amount) amount.textContent = sats(price);
		if (about) { about.textContent = note; about.hidden = !note; }
		if (open) open.href = `lightning:${invoice}`;
		if (qr) await drawInvoice(qr, invoice);
		if (copy) copy.dataset.copy = invoice;
		if (close) close.onclick = () => dialog.close();

		return new Promise(resolve => {
			let preimage: string | null = null;
			const poll = window.setInterval(async () => {
				try {
					const response = await fetch(`/api/v2/payments/invoices/${encodeURIComponent(invoice)}`);
					const data = await response.json();
					if (data && data.invoice && data.invoice.isPaid == true && dialog.open) {
						preimage = String(data.invoice.preimage || '');
						dialog.close();
					}
				} catch { /* next tick tries again */ }
			}, 3000);
			dialog.addEventListener('close', () => { window.clearInterval(poll); resolve(preimage); }, { once: true });
			dialog.showModal();
		});
	};

	const payFor = async (item: Item): Promise<void> => {
		const preimage = await askPayment(item.invoice, item.sats, '');
		if (preimage == null) return;
		item.preimage = preimage;
		item.price = 'paid';
		paint(item);
	};

	/**
	 * One invoice for what the balance lacks to pay every file. Signed with the key of
	 * the files, which may not be the one signed in here.
	 * @returns False when it wasn't paid: nothing is uploaded.
	 */
	const payTogether = async (): Promise<boolean> => {
		const price = cost();
		if (price <= balance) return true;
		const url = '/api/v2/account/deposit';
		const auth = await sign(27235, [['u', `${window.location.protocol}//${window.location.hostname}${url}`], ['method', 'POST']], 'Pay for the files to upload');
		const response = await fetch(url, { method: 'POST', credentials: 'omit', headers: { 'Authorization': 'Nostr ' + auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ cover: price }) });
		const data = await response.json().catch(() => ({}));
		if (data.status != 'success') throw new Error(data.message || `The server answered ${response.status}`);
		if (data.payment_request) {
			if (await askPayment(data.payment_request, data.amount, "Each file takes its price from your balance as it uploads. By paying, you agree that the sats are added to your balance right away and can't be withdrawn or refunded.") == null) return false;
		}
		balance = Math.max(balance, price);
		return true;
	};

	// ── Upload ─────────────────────────────────────────────────
	const send = async (item: Item): Promise<void> => {
		item.run = 'uploading';
		item.reason = '';
		paint(item);
		try {
			let response: Response;
			for (const limit = Date.now() + LIMITED_FOR; ;) {
				const headers: Record<string, string> = { 'Authorization': 'Nostr ' + await authorize(item), 'Content-Type': item.type, 'X-SHA-256': item.hash };
				if (item.preimage) headers['X-Lightning'] = item.preimage;
				if (item.transform) headers['Prefer'] = 'respond-async';
				response = await fetch(endpointOf(item.transform), { method: 'PUT', headers, body: item.file });
				if (response.status != 429 || Date.now() > limit) break;
				// Servers take a few files per minute: a long queue waits for its turn.
				const seconds = Math.min(120, Number(response.headers.get('Retry-After')) || 30) + 1;
				// By the clock: timers run late in a tab nobody is looking at.
				for (const until = Date.now() + seconds * 1000; Date.now() < until;) {
					const left = Math.ceil((until - Date.now()) / 1000);
					item.reason = `Waits ${left} s`;
					say(`This server takes a few files per minute. The rest follow in ${left} s, keep this page open.`);
					paint(item);
					await new Promise(resolve => window.setTimeout(resolve, 1000));
				}
				item.reason = '';
				say('');
				paint(item);
			}
			// Being resized: ask how it goes until there is an answer.
			const limit = Date.now() + PROCESSING_LIMIT;
			let missed = 0;
			for (let job = response.headers.get('Location') || ''; response.status == 202 && job;) {
				const info = await response.json().catch(() => ({}));
				item.reason = info.percentage ? `Processing ${info.percentage}%` : 'Processing…';
				paint(item);
				if (Date.now() > limit) throw new Error('The server is still processing this file. Look for it later in your files.');
				await new Promise(resolve => window.setTimeout(resolve, 1000 * (Number(response.headers.get('Retry-After')) || 1)));
				try { response = await fetch(job, { cache: 'no-store' }); missed = 0; }
				catch { if (++missed > 10) throw new Error('Lost the connection while the server was processing the file.'); }
			}
			const data = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(data.message || response.headers.get('X-Reason') || `Upload failed (${response.status})`);
			const url = String(data.url || '');
			if (!url) throw new Error('The server did not return a URL');
			item.url = url;
			item.run = 'done';
			if (item.price == 'balance') balance = Math.max(0, balance - item.sats);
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
		if (!signer()) { say(NO_SIGNER, true); return; }
		busy = true;
		refreshStart();
		say('');
		try {
			if (!await payTogether()) { busy = false; refreshStart(); say('Not paid. Nothing was uploaded.'); return; }
		} catch (error) {
			busy = false;
			refreshStart();
			say(error instanceof Error ? error.message : String(error), true);
			return;
		}
		start.textContent = 'Uploading…';
		for (const item of items.filter(ready)) await send(item);
		busy = false;
		refreshStart();
		const done = items.filter(i => i.run == 'done').length;
		if (done && !root.querySelector('.nc-up-status[data-state="error"]')) say(`${done} ${done == 1 ? 'file' : 'files'} uploaded.`);
		if (!loggedIn && done) {
			root.querySelector<HTMLElement>('[data-up-guest]')?.setAttribute('hidden', '');
			root.querySelector<HTMLElement>('[data-up-after]')?.removeAttribute('hidden');
		}
		document.dispatchEvent(new CustomEvent('uploadsFinished', { detail: { done, failed: items.filter(i => i.run == 'failed').length } }));
	});
	// Leaving the page would cut what is going up.
	guardLeaving({
		pending: () => busy,
		title: 'Stop the upload?',
		text: () => 'Files are still going up. The ones that have not finished will not be saved.',
		stay: 'Keep uploading',
		leave: 'Leave',
	});

	// Said before anyone picks a file. Extensions add window.nostr a moment after the page loads.
	const noSigner = root.querySelector<HTMLElement>('[data-up-nosigner]');
	const keyLooked = useKeptKey(root.dataset.pubkey || '');
	if (noSigner) window.setTimeout(() => { void keyLooked.then(() => { noSigner.hidden = signer() != null; }); }, 800);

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
	return files => { add(files); };
};

export { initUpload };
