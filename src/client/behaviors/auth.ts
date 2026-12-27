/**
 * Sign-in and register pages ([data-auth="login" | "register"]). Errors and confirmations show inline in [data-auth-msg] instead of modals.
 */

import { decode, npubEncode } from 'nostr-tools/nip19';
import { robotNode } from '../lib/dom.js';
import { isAddress, keyOfAddress } from '../lib/nip05.js';
import { drawInvoice } from '../lib/qr.js';
import { wireTabs } from '../lib/tabs.js';

interface NostrSigner {
	getPublicKey: () => Promise<string>;
	signEvent: (event: object) => Promise<object>;
}
interface DomainInfo { requireinvite: boolean; requirepayment: boolean; minUsernameLength: number; maxUsernameLength: number }

const signer = (): NostrSigner | null => (window as unknown as { nostr?: NostrSigner }).nostr || null;

const sha256Hex = async (text: string): Promise<string> => {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
};

const postJson = async (url: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status?: string; message?: string; [key: string]: unknown }> => {
	let response: Response;
	try {
		response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body == 'string' ? body : JSON.stringify(body) });
	} catch { return { status: 'error', message: 'Could not reach the server. Check your connection and try again.' }; }
	try { return await response.json(); } catch {
		return { status: 'error', message: response.status == 429 ? 'Too many attempts. Wait a minute and try again.' : `The server had a problem (${response.status}). Try again in a moment.` };
	}
};

const busy = async (button: HTMLButtonElement | null, label: string, work: () => Promise<void>): Promise<void> => {
	if (!button) { await work(); return; }
	const before = button.textContent || '';
	button.disabled = true;
	button.textContent = label;
	try { await work(); } finally { button.disabled = false; button.textContent = before; }
};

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

	// Extension.
	const extButton = root.querySelector<HTMLButtonElement>('[data-auth-ext]');
	extButton?.addEventListener('click', () => busy(extButton, 'Waiting for the extension…', async () => {
		const nostr = signer();
		if (!nostr) { say('No Nostr extension found in this browser. Use a one-time code instead.'); return; }
		let event: object;
		try {
			await nostr.getPublicKey();
			event = await nostr.signEvent({
				kind: 27235,
				created_at: Math.floor(Date.now() / 1000),
				tags: [['u', location.href], ['method', 'POST'], ['cookie', remember() ? 'true' : 'false']],
				content: '',
			});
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

// ── Register ───────────────────────────────────────────────────
const initRegister = (root: HTMLElement): void => {
	const msg = root.querySelector<HTMLElement>('[data-auth-msg]');
	const say = (text: string, state = 'bad'): void => { if (msg) { msg.textContent = text; msg.dataset.state = state; } };
	const nameInput = root.querySelector<HTMLInputElement>('#reg-name');
	const domainSelect = root.querySelector<HTMLSelectElement>('#reg-domain');
	const hint = root.querySelector<HTMLElement>('[data-reg-hint]');
	const terms = root.querySelector<HTMLElement>('[data-reg-terms]');
	const invite = root.querySelector<HTMLElement>('[data-reg-invite]');
	const keyInput = root.querySelector<HTMLInputElement>('#reg-key');
	const sampleDomain = root.querySelector<HTMLElement>('[data-reg-sample-domain]');
	const sampleKey = root.querySelector<HTMLElement>('[data-reg-sample-key]');
	const sampleRobot = root.querySelector<HTMLElement>('[data-reg-robot]');
	const sampleName = root.querySelector<HTMLElement>('[data-reg-sample-name]');
	let domains: { [domain: string]: DomainInfo } = {};

	const setHint = (text: string, state = ''): void => {
		if (!hint) return;
		hint.textContent = text;
		if (state) hint.dataset.state = state; else delete hint.dataset.state;
		nameInput?.setAttribute('aria-invalid', String(state == 'bad'));
	};
	const domain = (): string => domainSelect?.value || '';
	// Never drops characters: the name registered is the one on screen.
	const clean = (value: string): string => value.toLowerCase().trim();
	const NAME = /^[a-z0-9_-]+$/;
	const NAME_RULE = 'Use letters, numbers, dashes and underscores only.';

	const describeDomain = (): void => {
		const info = domains[domain()];
		if (invite) invite.hidden = !info?.requireinvite;
		const who = invite?.querySelector<HTMLAnchorElement>('[data-reg-invite-who]');
		if (who) who.href = `/directory?domain=${encodeURIComponent(domain())}`;
		if (terms) {
			const parts = [info?.requirepayment ? 'Paid once, no refunds. Shorter names cost more' : 'Free', info?.requireinvite ? 'invitation needed' : ''];
			if (info) parts.push(`${info.minUsernameLength}–${info.maxUsernameLength} characters`);
			terms.textContent = parts.filter(Boolean).join(' · ');
		}
		const name = clean(nameInput?.value || '');
		if (sampleName) sampleName.textContent = NAME.test(name) ? name : 'yourname';
		if (sampleDomain) sampleDomain.textContent = `@${domain()}`;
	};

	// With the key of whoever registers, the robot and the npub are theirs.
	const hexKey = (): string => {
		let hex = clean(keyInput?.value || '');
		try { if (hex.startsWith('npub1')) hex = String(decode(hex).data); } catch { /* still being typed */ }
		return /^[a-f0-9]{64}$/.test(hex) ? hex : '';
	};
	const showKey = (): void => {
		const hex = hexKey();
		if (!hex) return;
		if (sampleKey) sampleKey.textContent = npubEncode(hex);
		sampleRobot?.replaceChildren(robotNode(hex));
	};
	keyInput?.addEventListener('input', showKey);

	// One /available call drives both the availability line and the price.
	let pending = 0;
	const check = async (): Promise<void> => {
		const name = clean(nameInput?.value || '');
		describeDomain();
		const ticket = ++pending;
		if (!name) { setHint('Letters, numbers, dashes and underscores.'); return; }
		if (!NAME.test(name)) { setHint(NAME_RULE, 'bad'); return; }
		setHint('Checking…');
		try {
			const response = await fetch(`/api/v2/register/available?name=${encodeURIComponent(name)}&domain=${encodeURIComponent(domain())}`);
			const data = await response.json();
			if (ticket != pending) return;
			const price = Number(data?.price);
			const cost = Number.isFinite(price) && price > 0 ? ` · ${price.toLocaleString('en')} sats` : '';
			if (data.available === true) setHint(`${name}@${domain()} is available${cost}`, 'ok');
			else if (data.reason) setHint(String(data.reason), 'warn');
			else setHint(`${name}@${domain()} is taken`, 'bad');
		} catch { if (ticket == pending) setHint('Could not check right now.', 'warn'); }
	};
	let timer = 0;
	nameInput?.addEventListener('input', () => { window.clearTimeout(timer); timer = window.setTimeout(check, 250); describeDomain(); });
	domainSelect?.addEventListener('change', check);

	root.querySelector('[data-reg-fromext]')?.addEventListener('click', async () => {
		const nostr = signer();
		if (!nostr) { say('No Nostr extension found in this browser. Paste your npub instead.'); return; }
		try { if (keyInput) keyInput.value = await nostr.getPublicKey(); showKey(); say(''); } catch { say('The extension did not share your key.'); }
	});

	// Domains, then the prefill from ?name=&domain= (the home claim widget).
	const load = async (): Promise<void> => {
		try {
			const data = await (await fetch('/api/v2/domains')).json();
			domains = data?.availableDomains || {};
			const names = Object.keys(domains);
			if (domainSelect && names.length) {
				domainSelect.replaceChildren(...names.map(name => new Option(name, name)));
			}
		} catch { /* keep the server's own domain */ }
		const params = new URLSearchParams(location.search);
		const wanted = params.get('domain');
		if (wanted && domainSelect && [...domainSelect.options].some(o => o.value == wanted)) domainSelect.value = wanted;
		// An invite link brings its code.
		const code = root.querySelector<HTMLInputElement>('#reg-invite');
		if (code && params.get('invite')) code.value = String(params.get('invite')).trim().slice(0, 32);
		const name = params.get('name');
		if (name && nameInput) { nameInput.value = clean(name).slice(0, 64); nameInput.focus(); }
		describeDomain();
		if (nameInput?.value) check();
	};
	load();

	// ── Submit, then whatever steps the server asks for ──
	const form = root.querySelector<HTMLFormElement>('[data-reg-form]');
	const next = root.querySelector<HTMLElement>('[data-reg-next]');
	const intro = root.querySelector<HTMLElement>('[data-reg-intro]');
	const otcStep = root.querySelector<HTMLElement>('[data-reg-otc]');
	const payStep = root.querySelector<HTMLElement>('[data-reg-pay]');
	const doneStep = root.querySelector<HTMLElement>('[data-reg-done]');
	let address = '';
	let polling = 0;

	const finishIfClear = (): void => {
		if ((otcStep?.hidden ?? true) && (payStep?.hidden ?? true) && doneStep) {
			doneStep.hidden = false;
			const kicker = next?.querySelector<HTMLElement>('.nc-auth-kicker');
			if (kicker) kicker.textContent = 'Registered';
			next?.querySelector<HTMLElement>('[data-reg-address]')?.focus({ preventScroll: true });
			offerLists();
		}
	};

	// What they left ticked: each list they would sign, on screen, one after the other.
	// Without an extension the buttons stay for later.
	const lists = root.querySelector<HTMLElement>('[data-reg-lists]');
	const offerLists = async (): Promise<void> => {
		const wanted = (['relay', 'blossom'] as const).filter(what => root.querySelector<HTMLInputElement>(`[data-reg-list="${what}"]`)?.checked);
		if (!lists?.hidden || !wanted.length) return;
		for (const row of lists.querySelectorAll<HTMLElement>('[data-reg-add]')) row.hidden = !wanted.some(what => what == row.dataset.regAdd);
		lists.hidden = false;
		const [{ mountAddToNostr }, { DEFAULT_RELAYS }] = await Promise.all([import('../lib/add-to-nostr.js'), import('../lib/nostr.js')]);
		const ours = root.dataset.relay || '';
		const open = mountAddToNostr(root, { pubkey: hexKey(), readRelays: () => [...new Set([...(ours ? [ours] : []), ...DEFAULT_RELAYS])] });
		if (signer()) { for (const what of wanted) await open(what); return; }
		// Nothing here can sign: they add it in the app that holds their key.
		for (const part of lists.querySelectorAll<HTMLElement>('[data-reg-sign]')) part.hidden = true;
		for (const part of lists.querySelectorAll<HTMLElement>('[data-reg-byhand]')) part.hidden = false;
	};

	const showPayment = async (invoice: string, sats: number): Promise<void> => {
		if (!payStep) return;
		payStep.hidden = false;
		const satsLabel = payStep.querySelector<HTMLElement>('[data-reg-sats]');
		if (satsLabel) satsLabel.textContent = sats.toLocaleString('en');
		const wallet = payStep.querySelector<HTMLAnchorElement>('[data-reg-wallet]');
		if (wallet) wallet.href = `lightning:${invoice}`;
		const copy = payStep.querySelector<HTMLButtonElement>('[data-reg-copy]');
		if (copy) copy.dataset.copy = invoice;
		const box = payStep.querySelector<HTMLElement>('[data-reg-qr]');
		if (box) await drawInvoice(box, invoice, 1);
		const wait = payStep.querySelector<HTMLElement>('[data-reg-wait]');
		const parts = payStep.querySelectorAll<HTMLElement>('[data-reg-invoice]');
		const again = payStep.querySelector<HTMLElement>('[data-reg-again]');
		const expired = (yes: boolean): void => {
			for (const part of parts) part.hidden = yes;
			if (again) again.hidden = !yes;
		};
		expired(false);
		if (wait) wait.textContent = 'Waiting for the payment…';
		window.clearInterval(polling);
		polling = window.setInterval(async () => {
			try {
				const data = await (await fetch(`/api/v2/payments/invoices/${encodeURIComponent(invoice)}`)).json();
				if (data?.status == 'success' && data.invoice?.isPaid == true) {
					window.clearInterval(polling);
					payStep.hidden = true;
					finishIfClear();
					return;
				}
				// Asked again past its end: the last payment may still have been on its way.
				const ends = new Date(data?.invoice?.expiryDate).getTime();
				if (ends && Date.now() > ends + 20000) {
					window.clearInterval(polling);
					expired(true);
					if (wait) wait.textContent = 'This invoice expired. The name is still yours for a day.';
				} else if (ends && wait) wait.textContent = `Waiting for the payment. The invoice is good until ${new Date(ends).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`;
			} catch { /* try again next tick */ }
		}, 5000);
	};

	let lastType = 'otc';
	const submit = async (type: string): Promise<void> => {
		lastType = type;
		say('');
		const username = clean(nameInput?.value || '');
		const dom = domain();
		const info = domains[dom];
		let pubkey = (keyInput?.value || '').trim();
		const nostr = signer();
		if (type == 'nip07') {
			if (!nostr) { say('No Nostr extension found in this browser. Register with a one-time code instead.'); return; }
			try { pubkey = await nostr.getPublicKey(); if (keyInput) keyInput.value = pubkey; showKey(); } catch { say('The extension did not share your key.'); return; }
		}
		if (!username || !pubkey || !dom) { say('Pick a name and enter your public key.'); return; }
		if (!NAME.test(username)) { say(NAME_RULE); nameInput?.focus(); return; }
		if (info && (username.length < info.minUsernameLength || username.length > info.maxUsernameLength)) { say(`Names on ${dom} are ${info.minUsernameLength} to ${info.maxUsernameLength} characters.`); nameInput?.focus(); return; }
		if ((pubkey.startsWith('npub') && pubkey.length < 57) || (!pubkey.startsWith('npub') && !/^[a-f0-9]{64}$/i.test(pubkey))) { say('That public key does not look right.'); keyInput?.focus(); return; }

		const body = {
			pubkey,
			username,
			domain: dom,
			password: root.querySelector<HTMLInputElement>('#reg-pass')?.value || '',
			inviteCode: root.querySelector<HTMLInputElement>('#reg-invite')?.value || '',
		};
		const headers: Record<string, string> = {};
		if (type == 'nip07' && nostr) {
			try {
				const signed = await nostr.signEvent({
					kind: 27235,
					created_at: Math.floor(Date.now() / 1000),
					tags: [['method', 'POST'], ['u', location.href], ['payload', await sha256Hex(JSON.stringify(body))]],
					content: 'NIP98 auth event - This event is used to check that you can sign with the pubkey you want to register. Will not be published on nostr.',
				});
				headers.Authorization = 'Nostr ' + btoa(JSON.stringify(signed));
			} catch { say('The extension did not sign the request.'); return; }
		}

		const data = await postJson('/api/v2/register', body, headers);
		if (data.status != 'success') { say(String(data.message || 'Registration failed.')); return; }

		address = `${username}@${dom}`;
		const copyAddress = root.querySelector<HTMLButtonElement>('[data-reg-copy-address]');
		if (copyAddress) copyAddress.dataset.copy = address;
		if (form) form.hidden = true;
		if (intro) intro.hidden = true;
		if (next) next.hidden = false;
		const label = next?.querySelector<HTMLElement>('[data-reg-address]');
		if (label) { label.textContent = address; label.focus({ preventScroll: true }); }
		if (data.otc == true && otcStep) otcStep.hidden = false;
		if (data.payment_request) await showPayment(String(data.payment_request), Number(data.satoshi) || 0);
		finishIfClear();
		next?.scrollIntoView({ block: 'start', behavior: 'smooth' });
	};

	// Enter registers with the first button on screen: the extension when there is one.
	const submits = [...root.querySelectorAll<HTMLButtonElement>('[data-reg-submit]')];
	form?.addEventListener('submit', event => {
		event.preventDefault();
		if (submits.some(b => b.disabled)) return;
		const pressed = (event as SubmitEvent).submitter as HTMLButtonElement | null;
		const button = pressed?.dataset.regSubmit ? pressed : submits.find(b => b.dataset.regSubmit == (signer() ? 'nip07' : 'otc')) || submits[0];
		const others = submits.filter(b => b != button);
		for (const b of others) b.disabled = true;
		busy(button, 'Registering…', () => submit(button.dataset.regSubmit || 'otc')).finally(() => { for (const b of others) b.disabled = false; });
	});

	// A new invoice for the same registration.
	const renew = root.querySelector<HTMLButtonElement>('[data-reg-again]');
	renew?.addEventListener('click', () => busy(renew, 'Asking for it…', async () => {
		await submit(lastType);
		const problem = root.querySelector('[data-auth-msg]')?.textContent;
		if (problem) sayOtc(problem);
	}));

	const otcForm = root.querySelector<HTMLFormElement>('[data-reg-otc]');
	const otcButton = root.querySelector<HTMLButtonElement>('[data-reg-otc-submit]');
	const sayOtc = (text: string): void => { const box = root.querySelector<HTMLElement>('[data-reg-msg]'); if (box) { box.textContent = text; box.dataset.state = 'bad'; } };
	otcForm?.addEventListener('submit', event => { event.preventDefault(); if (otcButton?.disabled) return; busy(otcButton, 'Checking…', async () => {
		const input = root.querySelector<HTMLInputElement>('#reg-otc');
		const otc = (input?.value || '').trim();
		if (!otc) { sayOtc('Paste the code from your Nostr inbox.'); input?.focus(); return; }
		sayOtc('');
		const data = await postJson('/api/v2/register/validate', { otc, domain: domain(), pubkey: (keyInput?.value || '').trim() });
		if (data.status == 'success') {
			if (otcStep) otcStep.hidden = true;
			if (data.payment_request) await showPayment(String(data.payment_request), Number(data.satoshi) || 0);
			// Something to pay, and no invoice yet.
			else if (Number(data.satoshi) > 0) { sayOtc(String(data.message)); return; }
			finishIfClear();
		}
		else sayOtc(String(data.message || 'That code did not work.'));
	}); });

};

const initAuth = (): void => {
	const root = document.querySelector<HTMLElement>('[data-auth]');
	if (!root) return;
	if (root.dataset.auth == 'login') initLogin(root);
	if (root.dataset.auth == 'register') initRegister(root);
};

export { initAuth };
