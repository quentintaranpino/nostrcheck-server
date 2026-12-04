/**
 * Your account (/account). The server renders the addresses, storage and
 * balance; this adds:
 *   - the name and picture from the key's Nostr profile (kind 0);
 *   - Lightning forwarding, saved on the server (PUT / DELETE /api/v2/lightningaddress);
 *   - the latest files as thumbnails, from GET /api/v2/account/files;
 *   - when "Your Nostr profile" is opened, the kind 0 editor and the relay
 *     list editor (lib/profile-form.ts, lib/relay-list.ts), signed with the
 *     browser extension or an nsec typed in the page.
 */
import { el } from '../lib/dom.js';
import { fileDate, fileKind } from '../lib/file-facts.js';
import { DEFAULT_RELAYS, clean, newest, safeUrl, signer, type Kind0 } from '../lib/nostr.js';

interface FileRow { sha256: string; url: string; type: string; size: number; dim: string; uploaded: number; visibility: number }

const THUMBS = 8;

const initAccount = (): void => {
	const root = document.querySelector<HTMLElement>('[data-account]');
	if (!root) return;
	const pubkey = root.dataset.pubkey || '';
	if (!/^[a-f0-9]{64}$/.test(pubkey)) return;
	let addresses: string[] = [];
	try { addresses = JSON.parse(root.dataset.addresses || '[]'); } catch { addresses = []; }
	const serverRelay = root.dataset.serverRelay || '';
	const readRelays = (): string[] => [...new Set([...(serverRelay ? [serverRelay] : []), ...DEFAULT_RELAYS])];
	const $ = <T extends Element = HTMLElement>(selector: string): T | null => root.querySelector<T>(selector);

	// ── Name and picture from Nostr ────────────────────────────────────
	const showProfile = (profile: Kind0): void => {
		const name = clean(profile.display_name, 64) || clean(profile.name, 64);
		const h1 = $('[data-acct-name]');
		// The address stays the title when there is one; the Nostr name fills in otherwise.
		if (h1 && name && addresses.length == 0) h1.textContent = name;
		const avatar = $('[data-acct-avatar]');
		const picture = safeUrl(profile.picture);
		if (avatar && picture) {
			avatar.querySelector('img')?.remove();
			const img = el('img');
			img.alt = ''; img.referrerPolicy = 'no-referrer'; img.decoding = 'async'; img.src = picture;
			img.addEventListener('error', () => img.remove());
			avatar.append(img);
		}
	};
	try {
		const cached = JSON.parse(localStorage.getItem('profileData') || 'null');
		if (cached && typeof cached == 'object' && cached.pubkey == pubkey) showProfile(cached);
	} catch { /* no cache */ }
	newest(readRelays(), 0, pubkey).then(event => {
		if (!event) return;
		try {
			const profile = JSON.parse(event.content);
			if (!profile || typeof profile != 'object') return;
			showProfile(profile);
			try { localStorage.setItem('profileData', JSON.stringify({ ...profile, pubkey })); } catch { /* blocked */ }
		} catch { /* not JSON */ }
	});

	// ── Lightning forwarding (server side, no signing) ─────────────────
	const lnForm = $<HTMLFormElement>('[data-acct-ln-form]');
	if (lnForm) {
		const input = lnForm.querySelector<HTMLInputElement>('input');
		const saveButton = lnForm.querySelector<HTMLButtonElement>('[data-acct-ln-save]');
		const removeButton = lnForm.querySelector<HTMLButtonElement>('[data-acct-ln-remove]');
		const state = lnForm.querySelector<HTMLElement>('[data-acct-ln-state]');
		const say = (text: string, kind = ''): void => { if (state) { state.textContent = text; if (kind) state.dataset.state = kind; else delete state.dataset.state; } };
		const send = async (method: 'PUT' | 'DELETE', value = ''): Promise<boolean> => {
			const url = method == 'PUT' ? `/api/v2/lightningaddress/${encodeURIComponent(value)}` : '/api/v2/lightningaddress';
			const response = await fetch(url, { method, credentials: 'include', headers: { 'Content-Type': 'application/json' } });
			const data = await response.json().catch(() => ({}));
			if (data.status != 'success') throw new Error(data.message || `The server answered ${response.status}`);
			return true;
		};
		lnForm.addEventListener('submit', async event => {
			event.preventDefault();
			if (!input || !saveButton) return;
			const value = input.value.trim();
			if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) { input.setAttribute('aria-invalid', 'true'); say('That is not a Lightning address. It looks like name@wallet.com.', 'bad'); input.focus(); return; }
			if (value.length > 50) { input.setAttribute('aria-invalid', 'true'); say('Lightning addresses here are up to 50 characters.', 'bad'); return; }
			input.removeAttribute('aria-invalid');
			if (value == input.dataset.saved) { say('Forwarding is already set to that address.'); return; }
			saveButton.disabled = true;
			say('Saving…');
			try {
				await send('PUT', value);
				input.dataset.saved = value;
				if (removeButton) removeButton.hidden = false;
				say(`Saved. Payments now go to ${value}.`, 'ok');
			} catch (error) {
				say(`Not saved: ${error instanceof Error ? error.message : 'the server did not answer'}.`, 'bad');
			} finally { saveButton.disabled = false; }
		});
		input?.addEventListener('input', () => input.removeAttribute('aria-invalid'));
		removeButton?.addEventListener('click', async () => {
			removeButton.disabled = true;
			say('Stopping…');
			try {
				await send('DELETE');
				if (input) { input.value = ''; input.dataset.saved = ''; }
				removeButton.hidden = true;
				say('Forwarding is off: payments to your address here have nowhere to go.');
			} catch (error) {
				say(`Still forwarding: ${error instanceof Error ? error.message : 'the server did not answer'}.`, 'bad');
			} finally { removeButton.disabled = false; }
		});
	}

	// ── Latest files ───────────────────────────────────────────────────
	const thumbs = $('[data-acct-thumbs]');
	if (thumbs) {
		(async () => {
			try {
				const response = await fetch(`/api/v2/account/files?limit=${THUMBS}`, { credentials: 'include' });
				const data = await response.json();
				if (!Array.isArray(data.files)) return;
				const files: FileRow[] = data.files;
				for (const [index, file] of files.entries()) {
					const li = el('li');
					const link = el('a', 'nc-file');
					link.href = '/account/files';
					link.setAttribute('aria-label', `Open ${fileKind(file.type)} from ${fileDate(file.uploaded)}`);
					if (/^image\//.test(file.type)) {
						const img = el('img');
						img.src = file.url; img.alt = ''; img.loading = 'lazy'; img.decoding = 'async';
						img.addEventListener('error', () => { img.remove(); link.classList.add('nc-file-doc'); link.append(el('span', 'nc-file-ext', fileKind(file.type))); });
						link.append(img);
					} else {
						link.classList.add('nc-file-doc');
						link.append(el('span', 'nc-file-ext', fileKind(file.type)));
					}
					// Open the file in the viewer; the link stays for no-JS and new tabs.
					link.addEventListener('click', async event => {
						if (event.metaKey || event.ctrlKey || event.shiftKey) return;
						event.preventDefault();
						const { openViewer, extOf } = await import('../lib/viewer.js');
						openViewer({ items: () => files.map(f => ({ url: f.url, mime: f.type, ext: extOf(f.url), sha256: f.sha256, size: f.size, dim: f.dim, pubkey, created: f.uploaded, own: true })) }, index);
					});
					li.append(link);
					thumbs.append(li);
				}
			} catch { /* the count above still says what is there */ }
		})();
	}

	// ── Your Nostr profile: loaded the first time it is opened ─────────
	const nostr = $<HTMLDetailsElement>('[data-acct-nostr]');
	const nsecRow = $('[data-acct-nsec-row]');
	const nsecInput = $<HTMLInputElement>('#acct-nsec');
	const signerState = $('[data-acct-signer]');
	const needKey = (): void => { if (nsecRow) { nsecRow.hidden = false; nsecInput?.focus(); } };
	const nsec = (): string => nsecInput?.value || '';
	let started = false;
	const start = async (): Promise<void> => {
		if (started) return;
		started = true;
		// Extensions inject window.nostr a moment after load: give them that moment.
		window.setTimeout(() => {
			if (!signerState) return;
			if (signer()) signerState.textContent = 'Signing with your browser extension.';
			else { signerState.textContent = 'No Nostr browser extension found. You can sign with your nsec instead, or install one (Alby, nos2x).'; if (nsecRow) nsecRow.hidden = false; }
		}, 600);
		const form = $<HTMLFormElement>('[data-pf-form]');
		const [{ mountProfileForm }, { mountRelayList }] = await Promise.all([import('../lib/profile-form.js'), import('../lib/relay-list.js')]);
		if (form) mountProfileForm(form, { pubkey, readRelays, addresses, nsec, needKey, onSaved: profile => {
			showProfile(profile);
			try { localStorage.setItem('profileData', JSON.stringify({ ...profile, pubkey })); } catch { /* blocked */ }
		} });
		const relays = $<HTMLDetailsElement>('[data-acct-relays]');
		let relaysStarted = false;
		const startRelays = (): void => {
			if (relaysStarted || !relays) return;
			relaysStarted = true;
			mountRelayList(relays, { pubkey, owner: true, readRelays, nsec, needKey });
		};
		relays?.addEventListener('toggle', () => { if (relays.open) startRelays(); });
		if (relays?.open) startRelays();
	};
	nostr?.addEventListener('toggle', () => { if (nostr.open) { start(); history.replaceState(null, '', '#nostr'); } else history.replaceState(null, '', location.pathname); });
	if (nostr && location.hash == '#nostr') { nostr.open = true; start(); }
};

export { initAccount };
