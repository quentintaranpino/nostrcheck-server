/**
 * The sign-in page ([data-auth="login"]); the register one is in register.ts. Errors and confirmations show inline in [data-auth-msg] instead of modals.
 */

import { busy, postJson, signer } from '../lib/auth-form.js';
import { keptKey, keptKeys } from '../lib/kept-key.js';
import { isAddress, keyOfAddress } from '../lib/nip05.js';
import { wireTabs } from '../lib/tabs.js';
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
	};
	wireTabs(tabs, tab => select(tab.dataset.authTab || 'ext'));
	select(signer() ? 'ext' : 'otc');

	const request = () => ({
		kind: 27235,
		created_at: Math.floor(Date.now() / 1000),
		tags: [['u', location.href], ['method', 'POST'], ['cookie', remember() ? 'true' : 'false']],
		content: '',
	});

	// The key made here, when the session ended before they signed out.
	const keptButton = root.querySelector<HTMLButtonElement>('[data-auth-kept]');
	keptKeys().then(keys => {
		if (!keptButton || !keys.length) return;
		keptButton.hidden = false;
		keptButton.addEventListener('click', () => busy(keptButton, 'Signing in…', async () => {
			const key = await keptKey(keys[keys.length - 1]);
			if (!key) { say('That key could not be read. Use the copy you saved.'); return; }
			const data = await postJson(endpoint, key.sign(request()));
			if (data.status == 'success') done(); else say(String(data.message || 'Sign-in failed.'));
		}));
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
				if (/^nsec1/i.test(key)) {
					if (keyInput) keyInput.value = '';
					say('That is your private key (nsec). Never paste it into a website. Use your public key (npub) here.');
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
