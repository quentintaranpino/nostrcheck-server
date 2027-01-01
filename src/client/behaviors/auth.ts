/**
 * The sign-in page ([data-auth="login"]); the register one is in register.ts. Errors and confirmations show inline in [data-auth-msg] instead of modals.
 */

import { busy, postJson, signer } from '../lib/auth-form.js';
import type { Connected } from '../lib/bunker.js';
import { forgetKey, keepKey, keptKey, keptKeys } from '../lib/kept-key.js';
import { isAddress, keyOfAddress } from '../lib/nip05.js';
import { wireTabs } from '../lib/tabs.js';
import { bunkerKeys, forgetBunker } from '../lib/use-bunker.js';
import { initRegister } from './register.js';

// Where to go after signing in: the ?next= page the server sent us here from,
// else the page the visitor came from on this site, else the account page. Only
// same-site paths, so the link can't send anyone elsewhere.
const isAuthPage = (path: string): boolean => /^\/(api\/v2\/)?(login|register|logout)(\/|\?|#|$)/.test(path);
const sameSitePath = (path: string | null): string | null => {
	if (!path || !path.startsWith('/')) return null;
	try {
		const url = new URL(path, location.origin);
		return url.origin == location.origin && !isAuthPage(url.pathname) ? url.pathname + url.search + url.hash : null;
	} catch { return null; }
};
const afterLoginPage = (): string => {
	const next = sameSitePath(new URLSearchParams(location.search).get('next'));
	if (next) return next;
	try {
		const ref = new URL(document.referrer);
		if (ref.origin == location.origin) return sameSitePath(ref.pathname + ref.search + ref.hash) ?? '/account';
	} catch { /* no referrer */ }
	return '/account';
};

// ── Sign in ────────────────────────────────────────────────────
const initLogin = (root: HTMLElement): void => {
	const msg = root.querySelector<HTMLElement>('[data-auth-msg]');
	const say = (text: string, state = 'bad'): void => { if (msg) { msg.textContent = text; msg.dataset.state = state; } };
	const remember = (): boolean => !!root.querySelector<HTMLInputElement>('[data-auth-remember]')?.checked;
	// The form posts to the path of the page, which is also the NIP-98 "u" tag.
	const endpoint = location.pathname.replace(/\/$/, '');
	const done = (): void => { location.href = afterLoginPage(); };

	// Tabs.
	const tabs = [...root.querySelectorAll<HTMLButtonElement>('[data-auth-tab]')];
	const select = (name: string): void => {
		for (const tab of tabs) { const on = tab.dataset.authTab == name; tab.setAttribute('aria-selected', String(on)); tab.tabIndex = on ? 0 : -1; }
		for (const pane of root.querySelectorAll<HTMLElement>('[data-auth-pane]')) pane.hidden = pane.dataset.authPane != name;
		say('');
		if (name != 'bunker') stopWaiting();
	};
	// The code of a bunker waits for an app until they go elsewhere.
	let waiting: AbortController | null = null;
	const stopWaiting = (): void => { waiting?.abort(); waiting = null; };
	wireTabs(tabs, tab => select(tab.dataset.authTab || 'ext'));
	select(signer() ? 'ext' : 'otc');

	const request = () => ({
		kind: 27235,
		created_at: Math.floor(Date.now() / 1000),
		tags: [['u', location.href], ['method', 'POST'], ['cookie', remember() ? 'true' : 'false']],
		content: '',
	});

	// The keys kept here, when the session ended before they signed out.
	const keptButton = root.querySelector<HTMLButtonElement>('[data-auth-kept]');
	keptKeys().then(async keys => {
		if (!keptButton || !keys.length) return;
		const { npubEncode } = await import('nostr-tools/nip19');
		for (const pubkey of keys) {
			const button = keptButton.cloneNode(true) as HTMLButtonElement;
			if (keys.length > 1) button.textContent = `Sign in as ${npubEncode(pubkey).slice(0, 12)}…${npubEncode(pubkey).slice(-4)}`;
			button.hidden = false;
			const remove = document.createElement('button');
			remove.type = 'button';
			remove.className = 'nc-linkbutton nc-auth-forget';
			remove.textContent = 'Remove it from this browser';
			remove.setAttribute('aria-label', `${remove.textContent}, ${npubEncode(pubkey).slice(0, 12)}`);
			remove.addEventListener('click', async () => {
				const { askBeforeSignOut } = await import('../lib/sign-out.js');
				// One that can't be read asks nothing, and goes all the same.
				if (await askBeforeSignOut(pubkey, true) && await forgetKey(pubkey)) { button.remove(); remove.remove(); say('The key is no longer in this browser.', 'ok'); }
			});
			keptButton.before(button, remove);
			button.addEventListener('click', () => busy(button, 'Signing in…', async () => {
				const key = await keptKey(pubkey);
				if (!key) { say('That key could not be read. Use the copy you saved.'); return; }
				const data = await postJson(endpoint, key.sign(request()));
				key.wipe();
				if (data.status == 'success') done(); else say(String(data.message || 'Sign-in failed.'));
			}));
		}
	});

	// A private key typed here. It signs and is wiped, unless they ask to keep it.
	const ownForm = root.querySelector<HTMLFormElement>('[data-auth-own]');
	ownForm?.addEventListener('submit', event => {
		event.preventDefault();
		busy(ownForm.querySelector<HTMLButtonElement>('button[type="submit"]'), 'Signing in…', async () => {
			const input = root.querySelector<HTMLInputElement>('#own-key');
			const typed = (input?.value || '').trim();
			if (!typed) { say('Paste your private key. It starts with nsec1.'); input?.focus(); return; }
			const key = (await import('../lib/new-key.js')).keyFromNsec(typed);
			if (!key) { say('That is not a private key. It starts with nsec1.'); return; }
			try {
				const keep = !!root.querySelector<HTMLInputElement>('[data-auth-own-keep]')?.checked;
				const here = (await keptKeys()).includes(key.pubkey);
				if (keep && !await keepKey(key)) { say("This browser can't keep your key. Untick the box to sign in without keeping it."); return; }
				const data = await postJson(endpoint, key.sign(request()));
				if (data.status != 'success') { if (keep && !here) await forgetKey(key.pubkey); say(String(data.message || 'Sign-in failed.')); return; }
				if (input) input.value = '';
				done();
			} finally { key.wipe(); }
		});
	});

	// Extension.
	const extButton = root.querySelector<HTMLButtonElement>('[data-auth-ext]');
	extButton?.addEventListener('click', () => busy(extButton, 'Waiting for the extension…', async () => {
		const nostr = signer();
		if (!nostr) { say('No Nostr extension found in this browser. Use a one-time code instead.'); return; }
		let event: object;
		try {
			await nostr.getPublicKey();
			event = await nostr.signEvent(request());
		} catch { say('The extension did not sign the request.'); return; }
		const data = await postJson(endpoint, event);
		if (data.status == 'success') done(); else say(String(data.message || 'Sign-in failed.'));
	}));

	// Bunker: they paste its link, or its app scans our code.
	const bunkerPane = root.querySelector<HTMLElement>('[data-auth-pane="bunker"]');
	const bunkerForm = root.querySelector<HTMLFormElement>('[data-bunker-form]');
	const askApproval = (url: string): void => {
		say('Your bunker asks you to approve it. ', 'ok');
		const link = document.createElement('a');
		Object.assign(link, { href: url, target: '_blank', rel: 'noopener', textContent: 'Open its page' });
		msg?.append(link);
	};
	// Approving it late isn't a reason to connect again: the same bunker is asked once more.
	const askAgain = (bunker: Connected, text: string): void => {
		say(`${text} `);
		const button = document.createElement('button');
		Object.assign(button, { type: 'button', className: 'nc-button nc-auth-again', textContent: 'Ask again' });
		button.addEventListener('click', () => { void enterWith(bunker); });
		msg?.append(button);
	};
	const enterWith = async (bunker: Connected): Promise<void> => {
		let pubkey = '';
		say('Connected. Waiting for your bunker…', 'ok');
		try {
			pubkey = await bunker.getPublicKey();
			say('Connected. Approve the sign in if your bunker asks you.', 'ok');
			const data = await postJson(endpoint, await bunker.signEvent(request()));
			if (data.status != 'success') { askAgain(bunker, String(data.message || 'Sign-in failed.')); return; }
			// Another key signs here already: that one stays, and this isn't needed.
			if (!(await keptKeys()).includes(pubkey)) await bunker.keep();
			bunker.close();
			done();
		} catch (error) {
			const text = error instanceof Error ? error.message : 'Your bunker did not sign the request.';
			if (pubkey) { askAgain(bunker, text); return; }
			bunker.close();
			say(text);
		}
	};
	bunkerForm?.addEventListener('submit', event => {
		event.preventDefault();
		busy(bunkerForm.querySelector<HTMLButtonElement>('button[type="submit"]'), 'Waiting for your bunker…', async () => {
			const input = root.querySelector<HTMLInputElement>('#bunker-link');
			const typed = (input?.value || '').trim();
			say('');
			if (!typed) { say('Paste the link of your bunker. It starts with bunker://'); input?.focus(); return; }
			if (/^(nsec|ncryptsec)1/i.test(typed)) { if (input) input.value = ''; say('That is your private key. It doesn\'t go here. Paste the link of your bunker.'); return; }
			stopWaiting();
			let bunker: Connected;
			try { bunker = await (await import('../lib/bunker.js')).connectBunker(typed, askApproval); } catch (error) { say(error instanceof Error ? error.message : 'Your bunker did not answer.'); return; }
			await enterWith(bunker);
		});
	});
	const showCode = root.querySelector<HTMLButtonElement>('[data-bunker-show]');
	const codeBox = root.querySelector<HTMLElement>('[data-bunker-code]');
	let bunkerCode = '';
	showCode?.addEventListener('click', () => busy(showCode, 'One moment…', async () => {
		stopWaiting();
		const mine = new AbortController();
		waiting = mine;
		say('');
		const { inviteBunker } = await import('../lib/bunker.js');
		const { link, connected } = inviteBunker((bunkerPane?.dataset.relays || '').split(' ').filter(Boolean), bunkerPane?.dataset.name || location.hostname, mine.signal, askApproval);
		bunkerCode = link;
		root.querySelector('[data-bunker-open]')?.setAttribute('href', link);
		if (codeBox) codeBox.hidden = false;
		const box = root.querySelector<HTMLElement>('[data-bunker-qr]');
		if (box) await (await import('../lib/qr.js')).drawQr(box, link, 1);
		connected.then(enterWith, () => {
			if (waiting != mine) return;
			if (codeBox) codeBox.hidden = true;
			say('The connection was lost. Show a new code.');
		});
	}));
	const copyCode = root.querySelector<HTMLButtonElement>('[data-bunker-copy]');
	copyCode?.addEventListener('click', async () => {
		try { await navigator.clipboard.writeText(bunkerCode); copyCode.textContent = 'Copied'; } catch { copyCode.textContent = 'Not copied'; }
		window.setTimeout(() => { copyCode.textContent = 'Copy code'; }, 2000);
	});
	// The one they used here, when the session ended before they signed out.
	bunkerKeys().then(async keys => {
		const pubkey = keys[0];
		if (!pubkey || !bunkerForm) return;
		const again = document.createElement('button');
		again.type = 'button';
		again.className = 'nc-button nc-button-primary nc-auth-go nc-auth-kept';
		again.textContent = 'Sign in with your last bunker';
		again.addEventListener('click', () => busy(again, 'Waiting for your bunker…', async () => {
			const bunker = await (await import('../lib/bunker.js')).keptBunker(pubkey);
			if (bunker) { await enterWith(bunker); return; }
			await forgetBunker(pubkey);
			again.remove();
			say('That bunker could not be read. Paste its link again.');
		}));
		bunkerForm.before(again);
		bunkerForm.querySelector('button[type="submit"]')?.classList.remove('nc-button-primary');
		if (!signer()) select('bunker');
	});

	// One-time code: first the key, then the code.
	const otcForm = root.querySelector<HTMLFormElement>('[data-auth-pane="otc"]');
	const keyStep = root.querySelector<HTMLElement>('[data-otc-step="key"]');
	const codeStep = root.querySelector<HTMLElement>('[data-otc-step="code"]');
	const keyInput = root.querySelector<HTMLInputElement>('#otc-key');
	const codeInput = root.querySelector<HTMLInputElement>('#otc-code');
	const otcSubmit = root.querySelector<HTMLButtonElement>('[data-otc-submit]');
	const showStep = (step: 'key' | 'code'): void => {
		if (keyStep) keyStep.hidden = step != 'key';
		if (codeStep) codeStep.hidden = step != 'code';
		if (otcSubmit) otcSubmit.textContent = step == 'key' ? 'Send me a code' : 'Sign in';
		(step == 'key' ? keyInput : codeInput)?.focus();
	};
	// Who the code went to, in the form the server takes.
	let otcKey = '';
	root.querySelector('[data-otc-back]')?.addEventListener('click', () => { say(''); showStep('key'); });
	otcForm?.addEventListener('submit', event => {
		event.preventDefault();
		busy(otcSubmit, 'One moment…', async () => {
			if (codeStep?.hidden) {
				const key = (keyInput?.value || '').trim();
				if (!key) { say('Enter your npub, hex key or Nostr address.'); keyInput?.focus(); return; }
				// A private key never leaves the browser: it would travel in the URL.
				if (/^(nsec|ncryptsec)1/i.test(key)) {
					if (keyInput) keyInput.value = '';
					say('That is your private key. It doesn\'t go here. Use your public key (npub), or sign in with it under "Use your private key".');
					return;
				}
				otcKey = isAddress(key) ? await keyOfAddress(key) : key;
				if (!otcKey) { say(`We could not find the key of ${key}. Check it, or use your npub.`); return; }
				const data = await postJson(`${endpoint}/${encodeURIComponent(otcKey)}`, {});
				if (data.status != 'success') { say(String(data.message || 'Could not send the code.')); return; }
				const to = root.querySelector<HTMLElement>('[data-otc-to]');
				if (to) to.textContent = key.length > 20 && !isAddress(key) ? `${key.slice(0, 12)}…${key.slice(-6)}` : key;
				say('Code sent. Check your Nostr direct messages.', 'ok');
				showStep('code');
				return;
			}
			const code = (codeInput?.value || '').trim();
			if (!code) { say('Paste the code from your Nostr inbox.'); return; }
			const data = await postJson(endpoint, { otc: code, otcKey, rememberMe: remember() });
			if (data.status == 'success') done(); else say(String(data.message || 'That code did not work.'));
		});
	});

	// Password.
	const passForm = root.querySelector<HTMLFormElement>('[data-auth-pane="pass"]');
	passForm?.addEventListener('submit', event => {
		event.preventDefault();
		const button = passForm.querySelector<HTMLButtonElement>('button[type="submit"]');
		busy(button, 'Signing in…', async () => {
			const username = (root.querySelector<HTMLInputElement>('#pass-user')?.value || '').trim();
			const password = root.querySelector<HTMLInputElement>('#pass-word')?.value || '';
			if (!username || !password) { say('Enter your username and password.'); return; }
			const data = await postJson(endpoint, { username, password, rememberMe: remember() });
			if (data.status == 'success') done(); else say(String(data.message || 'Sign-in failed.'));
		});
	});
};

const initAuth = (): void => {
	const root = document.querySelector<HTMLElement>('[data-auth]');
	if (!root) return;
	if (root.dataset.auth == 'login') initLogin(root);
	if (root.dataset.auth == 'register') initRegister(root);
};

export { initAuth };
