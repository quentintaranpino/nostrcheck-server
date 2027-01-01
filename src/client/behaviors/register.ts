/**
 * The register page ([data-auth="register"]), one screen at a time: the name,
 * then whose key it is for (an extension, a bunker, a key in an app, or one made here),
 * then a code or a payment if the server asks for it.
 */
import { decode, npubEncode } from 'nostr-tools/nip19';
import { busy, postJson, sha256Hex, signer } from '../lib/auth-form.js';
import type { Connected } from '../lib/bunker.js';
import { wireBunker } from '../lib/bunker-form.js';
import { el, robotNode } from '../lib/dom.js';
import { fillDomains } from '../lib/domain-options.js';
import { setOwnSigner } from '../lib/nostr.js';
import { isPublicHost } from '../lib/nostr-lists.js';
import { forgetKey, keepKey, keptKey, keptKeys } from '../lib/kept-key.js';
import { drawInvoice } from '../lib/qr.js';
import { copyKey, saveKeyFile } from '../lib/save-key.js';
import { untilText } from '../lib/until.js';
import type { OwnKey } from '../lib/new-key.js';

interface DomainInfo { requireinvite: boolean; requirepayment: boolean; minUsernameLength: number; maxUsernameLength: number; freeGB?: number }
type Way = 'ext' | 'bunker' | 'key' | 'new' | 'session' | 'kept' | 'typed';
// What Alby and other wallets put in the page.
interface WebLN { enable: () => Promise<unknown>; sendPayment: (invoice: string) => Promise<unknown> }
type Delivery = { relay: string; ok: boolean };

// Asked for again sooner, the server answers with the code already on its way.
const RESEND_SECONDS = 60;
// The server waits a minute past the end of an invoice before it makes another.
const EXPIRY_GRACE_MS = 65000;

const initRegister = (root: HTMLElement): void => {
	const find = <T extends HTMLElement = HTMLElement>(selector: string): T | null => root.querySelector<T>(selector);
	const all = <T extends HTMLElement = HTMLElement>(selector: string): T[] => [...root.querySelectorAll<T>(selector)];
	const msg = find('[data-auth-msg]');
	const say = (text: string, state = 'bad'): void => {
		if (!msg) return;
		msg.textContent = text;
		msg.dataset.state = state;
		if (text && msg.getBoundingClientRect().top < 0) msg.scrollIntoView({ block: 'center' });
	};
	const nameInput = find<HTMLInputElement>('#reg-name');
	const domainSelect = find<HTMLSelectElement>('#reg-domain');
	const hint = find('[data-reg-hint]');
	const terms = find('[data-reg-terms]');
	const sampleName = find('[data-reg-sample-name]');
	const sampleDomain = find('[data-reg-sample-domain]');
	const invite = find('[data-reg-invite]');
	const keyInput = find<HTMLInputElement>('#reg-key');
	const saved = find<HTMLInputElement>('[data-reg-saved]');
	const finishButton = find<HTMLButtonElement>('[data-reg-finish]');
	let domains: { [domain: string]: DomainInfo } = {};

	// Whose address it is. `own` is a key made here: only in this variable.
	let way: Way = 'key';
	let pubkey = '';
	let own: OwnKey | null = null;
	// One they already had and typed here. It only signs: its profile and lists are theirs.
	let typed: OwnKey | null = null;
	let bunker: Connected | null = null;
	let address = '';
	// The server gives names, and no Nostr addresses with them.
	const nameOnly = root.dataset.noAddress != undefined;
	const called = (name: string): string => nameOnly ? name : `${name}@${domain()}`;
	// Its key stays in this browser until they sign out.
	let kept = false;
	let polling = 0;

	const screen = (name: string): HTMLElement | null => find(`[data-reg-screen="${name}"]`);
	const show = (name: string): void => {
		say('');
		for (const one of all('[data-reg-screen]')) one.hidden = one.dataset.regScreen != name;
		const heading = screen(name)?.querySelector<HTMLElement>('h2');
		(name == 'start' ? nameInput : heading)?.focus({ preventScroll: true });
		// On a phone the panel is under the introduction, and a long screen may be scrolled.
		const panel = find('[data-reg-flow]');
		if (panel && (panel.getBoundingClientRect().top < 0 || name != 'start')) panel.scrollIntoView({ block: 'nearest' });
	};

	const setHint = (text: string, state = '', price = ''): void => {
		if (!hint) return;
		hint.textContent = text;
		if (price) hint.append(' for ', el('strong', '', price));
		if (state) hint.dataset.state = state; else delete hint.dataset.state;
		nameInput?.setAttribute('aria-invalid', String(state == 'bad'));
	};
	const domain = (): string => domainSelect?.value || '';
	// Never drops characters: the name registered is the one on screen.
	const clean = (value: string): string => value.toLowerCase().trim();
	const NAME = /^[a-z0-9_-]+$/;
	const NAME_RULE = 'Use letters, numbers, dashes and underscores only.';

	// Until a key is known the robot is the one of the name.
	let keyed = false;
	const describeDomain = (): void => {
		const info = domains[domain()];
		if (invite) invite.hidden = !info?.requireinvite;
		const who = invite?.querySelector<HTMLAnchorElement>('[data-reg-invite-who]');
		if (who) who.href = `/directory?domain=${encodeURIComponent(domain())}`;
		if (terms) {
			const parts = [info?.requirepayment ? 'Paid once, with no renewals and no refunds. Shorter names cost more' : 'Free', info?.requireinvite ? 'invitation needed' : ''];
			if (info) parts.push(`${info.minUsernameLength}–${info.maxUsernameLength} characters`);
			terms.textContent = parts.filter(Boolean).join(' · ');
		}
		const name = clean(nameInput?.value || '');
		const shown = NAME.test(name) ? name : 'yourname';
		if (sampleName && sampleName.textContent != shown) {
			sampleName.textContent = shown;
			if (!keyed) find('[data-reg-robot]')?.replaceChildren(robotNode(shown));
		}
		if (sampleDomain) sampleDomain.textContent = `@${domain()}`;
		const space = find('[data-reg-space]');
		if (space && info?.freeGB !== undefined) {
			space.textContent = `${info.freeGB} GB`;
			space.hidden = !info.freeGB;
		}
	};

	// The name plate: with the key of whoever registers, the robot and the npub are theirs.
	const showKey = (hex: string): void => {
		if (!hex) return;
		keyed = true;
		const key = find('[data-reg-sample-key]');
		if (key) key.textContent = npubEncode(hex);
		find('[data-reg-robot]')?.replaceChildren(robotNode(hex));
	};
	const readKey = (value: string): string => {
		let hex = value.trim().toLowerCase();
		try { if (hex.startsWith('npub1')) hex = String(decode(hex).data); } catch { /* still being typed */ }
		return /^[a-f0-9]{64}$/.test(hex) ? hex : '';
	};
	keyInput?.addEventListener('input', () => showKey(readKey(keyInput.value)));

	// One /available call drives both the availability line and the price.
	let pending = 0;
	// Why this name can't be had, as far as we know.
	let refused = '';
	// Taken, maybe by the very key that asks: without it the page can't know.
	let taken = false;
	let sats = 0;
	const check = async (): Promise<void> => {
		const name = clean(nameInput?.value || '');
		describeDomain();
		const ticket = ++pending;
		refused = '';
		taken = false;
		if (!name) { setHint('Letters, numbers, dashes and underscores.'); return; }
		if (!NAME.test(name)) { setHint(NAME_RULE, 'bad'); return; }
		setHint('Checking…');
		try {
			const response = await fetch(`/api/v2/register/available?name=${encodeURIComponent(name)}&domain=${encodeURIComponent(domain())}`);
			const data = await response.json();
			if (ticket != pending) return;
			const price = Number(data?.price);
			const cost = Number.isFinite(price) && price > 0 ? `${price.toLocaleString('en')} sats` : '';
			const free = data.available === true;
			sats = free && price > 0 ? price : 0;
			if (data.waiting === true) { setHint(`${called(name)} waits for your payment. Taking another name lets it go.`, 'ok'); return; }
			taken = !free && !data.reason;
			if (!free) refused = data.reason ? String(data.reason) : `${called(name)} is taken.`;
			if (free) setHint(`${called(name)} is available`, 'ok', cost);
			else if (data.reason) setHint(String(data.reason), 'warn');
			else setHint(`${called(name)} is taken${cost ? '. If you left it unpaid, continue with the same key' : ''}`, 'bad');
		} catch { if (ticket == pending) setHint('Could not check right now.', 'warn'); }
	};
	let timer = 0;
	nameInput?.addEventListener('input', () => { window.clearTimeout(timer); timer = window.setTimeout(check, 250); describeDomain(); });
	domainSelect?.addEventListener('change', check);

	// Domains, then the prefill from ?name=&domain= (the home claim widget).
	const load = async (): Promise<void> => {
		try {
			const data = await (await fetch('/api/v2/domains')).json();
			domains = data?.availableDomains || {};
			if (domainSelect) fillDomains(domainSelect, domains);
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
	const loaded = load();

	/**
	 * What can be told about the name before asking the server for it.
	 * @param known - The key exists already, so a taken name could be its own, waiting to be paid.
	 */
	const nameReady = (known = false): boolean => {
		const name = clean(nameInput?.value || '');
		const info = domains[domain()];
		const code = find<HTMLInputElement>('#reg-invite');
		const problem = !name ? 'Pick a name first.'
			: !NAME.test(name) ? NAME_RULE
				: info && (name.length < info.minUsernameLength || name.length > info.maxUsernameLength) ? `Names on ${domain()} are ${info.minUsernameLength} to ${info.maxUsernameLength} characters.`
					: known && taken ? '' : refused;
		if (problem) { say(problem); nameInput?.focus(); return false; }
		if (info?.requireinvite && !code?.value.trim()) { say('This domain needs an invitation code.'); code?.focus(); return false; }
		return true;
	};

	// ── A key made here ──
	const warnLeaving = (event: BeforeUnloadEvent): void => { event.preventDefault(); };
	const secretBox = find('[data-reg-secret]');
	const showButton = find<HTMLButtonElement>('[data-reg-show]');
	// Out of the page until it is asked for.
	const reveal = (yes: boolean): void => {
		if (!secretBox || !showButton) return;
		secretBox.textContent = yes && own ? own.nsec() : '•'.repeat(28);
		secretBox.toggleAttribute('data-hidden', !yes);
		if (yes) secretBox.removeAttribute('aria-hidden'); else secretBox.setAttribute('aria-hidden', 'true');
		showButton.textContent = yes ? 'Hide it' : 'Show it';
		showButton.setAttribute('aria-pressed', String(yes));
	};
	const useOwn = (key: OwnKey | null): void => {
		if (own && own != key) own.wipe();
		own = key;
		find('[data-reg-fresh]')?.remove();
		const ways = find('[data-reg-ways]'), mine = find('[data-reg-mine]'), npub = find('[data-reg-mine-npub]');
		if (ways) ways.hidden = !!key;
		if (mine) mine.hidden = !key;
		if (npub) npub.textContent = key?.npub || '';
		if (saved) saved.checked = false;
		if (finishButton) finishButton.disabled = true;
		const fileState = find('[data-reg-kept]');
		if (fileState) fileState.textContent = '';
		reveal(false);
		window.removeEventListener('beforeunload', warnLeaving);
		if (!key) return;
		way = 'new';
		pubkey = key.pubkey;
		showKey(pubkey);
		window.addEventListener('beforeunload', warnLeaving);
	};
	const toSave = (): void => {
		if (!nameReady()) return;
		if (finishButton) finishButton.textContent = sats ? `Continue to pay ${sats.toLocaleString('en')} sats` : `Register ${clean(nameInput?.value || '')}@${domain()}`;
		show('save');
	};
	const create = find<HTMLButtonElement>('[data-reg-create]');
	create?.addEventListener('click', () => busy(create, 'Making it…', async () => {
		const { makeKey } = await import('../lib/new-key.js');
		useOwn(makeKey());
		toSave();
	}));
	find('[data-reg-has]')?.addEventListener('click', () => {
		find('[data-reg-fresh]')?.remove();
		const ways = find('[data-reg-ways]');
		if (ways) ways.hidden = false;
		all('[data-reg-ways] [data-reg-way]').find(button => !button.hidden)?.focus();
	});
	find('[data-reg-forget]')?.addEventListener('click', () => { useOwn(null); pubkey = ''; });
	showButton?.addEventListener('click', () => reveal(showButton.getAttribute('aria-pressed') != 'true'));
	for (const button of all<HTMLButtonElement>('[data-reg-copykey]')) button.addEventListener('click', async () => {
		if (own && !await copyKey(button, own)) reveal(true);
	});
	const fileButton = find<HTMLButtonElement>('[data-reg-file]');
	const filePass = find<HTMLInputElement>('#reg-filepass');
	fileButton?.addEventListener('click', () => {
		const box = find('#reg-filebox');
		if (!box) return;
		box.hidden = !box.hidden;
		fileButton.setAttribute('aria-expanded', String(!box.hidden));
		if (!box.hidden) filePass?.focus();
	});
	const saveFile = find<HTMLButtonElement>('[data-reg-savefile]');
	const writeFile = (): Promise<void> => busy(saveFile, 'Preparing…', async () => {
		const fileState = find('[data-reg-kept]');
		if (!own) return;
		const problem = await saveKeyFile(own, filePass?.value || '', clean(nameInput?.value || ''));
		if (fileState) fileState.textContent = problem || 'File saved. Keep its password too.';
		if (problem) filePass?.focus(); else if (filePass) filePass.value = '';
	});
	saveFile?.addEventListener('click', writeFile);
	filePass?.addEventListener('keydown', event => { if (event.key == 'Enter') { event.preventDefault(); if (!saveFile?.disabled) writeFile(); } });
	saved?.addEventListener('change', () => { if (finishButton) finishButton.disabled = !saved.checked; });

	// Its first profile and lists. The address goes on the profile once it is active.
	const ours = (url = ''): string => { try { return isPublicHost(new URL(url).host) ? url : ''; } catch { return ''; } };
	const ourRelay = ours(root.dataset.relay), ourFiles = ours(root.dataset.files);
	const wantsPublish = (): boolean => !!own && !!find<HTMLInputElement>('[data-reg-publish]')?.checked;
	const publishFirst = async (active: boolean, lists: boolean): Promise<boolean> => {
		const key = own;
		if (!key) return false;
		// Its profile went out without an address, and there is none to add.
		if (nameOnly && !lists) return listsOut ?? false;
		const [{ firstLists, firstProfile, withAddress }, { DEFAULT_RELAYS, publish }, { readLatest }] = await Promise.all([import('../lib/new-key.js'), import('../lib/nostr.js'), import('../lib/replaceable.js')]);
		const relays = [...new Set([...(ourRelay ? [ourRelay] : []), ...DEFAULT_RELAYS])];
		const name = address.split('@')[0];
		// Published before paying: they may have filled it in an app since.
		const current = lists ? null : await readLatest(key.pubkey, [0], relays);
		const before = current?.events.get(0) || null;
		// Nobody answered: a bare one would go over theirs.
		if (current && !before && !current.sure) return false;
		const events = [before ? withAddress(before, address) : firstProfile(name, active && !nameOnly ? address : ''), ...(lists ? firstLists(ourRelay, ourFiles) : [])];
		return (await Promise.all(events.map(event => publish(relays, key.sign(event)))))[0];
	};
	let listsOut: Promise<boolean> | null = null;

	// ── The end ──
	const finish = async (): Promise<void> => {
		window.clearInterval(polling);
		const outcome = find('[data-reg-outcome]');
		const enter = find<HTMLAnchorElement>('[data-reg-enter]');
		for (const row of all('[data-setup="address"]')) row.dataset.value = address;
		for (const button of all<HTMLButtonElement>('[data-reg-copy-address]')) button.dataset.copy = address;
		window.removeEventListener('beforeunload', warnLeaving);
		show('done');
		if (outcome) outcome.textContent = `Your ${nameOnly ? 'account' : 'address'} is active.`;
		const isNew = !!own;
		const newKey = find('[data-reg-newkey]'), lists = find('[data-reg-lists]');
		if (newKey) newKey.hidden = !isNew;
		const where = find('[data-reg-where]');
		if (where) where.textContent = kept ? 'Your key stays in this browser until you sign out. Keep your own copy too.' : 'Your key is still in this tab. It goes away when you leave.';
		if (lists) lists.hidden = isNew || lists.dataset.nothing != undefined;
		if (!isNew) await offerLists();
		const [signedIn, published] = await Promise.all([
			postJson('/login', { registered: true, key: pubkey }).then(data => data.status == 'success'),
			!wantsPublish() ? null : (async () => { await listsOut; return publishFirst(true, !listsOut); })(),
		]);
		if (enter && signedIn) { enter.href = '/account'; enter.textContent = 'Go to your account'; }
		const password = find('[data-reg-password]');
		if (password) password.hidden = !signedIn;
		if (outcome) outcome.textContent = [`Your ${nameOnly ? 'account' : 'address'} is active`, signedIn ? ' and you are signed in.' : '.',
			published ? ` Your new account is on Nostr, with this name${nameOnly ? '' : ' and address'} on its profile.` : '',
			published === false ? nameOnly ? ' No relay took your profile, so write it in your app.' : ' No relay took your profile, so add the address to it in your app.' : '',
			isNew && published === null && !nameOnly ? ' Nothing was published, so add the address to your profile in your app.' : ''].join('');
	};
	const offerLists = async (): Promise<void> => {
		const keptSigner = import('../lib/kept-key.js').then(m => typed?.pubkey == pubkey ? typed : m.keptKey(pubkey)).then(key => { if (key) setOwnSigner({ getPublicKey: async () => key.pubkey, signEvent: async event => key.sign(event as Parameters<typeof key.sign>[0]) }); return !!key; });
		const able = way == 'bunker' || await keptSigner || !!signer();
		for (const part of all('[data-reg-sign]')) part.hidden = !able;
		for (const part of all('[data-reg-byhand]')) part.hidden = able;
		if (!able) return;
		if (way == 'bunker') { for (const part of all('[data-reg-sign]')) if (part.tagName == 'P') part.textContent = 'What you already have stays. Untick what you don\'t want, and your bunker asks you to sign the rest.'; }
		else if (await keptSigner) { for (const part of all('[data-reg-sign]')) if (part.tagName == 'P') part.textContent = 'What you already have stays. Untick what you don\'t want.'; }
		const [{ mountSetup }, { DEFAULT_RELAYS }] = await Promise.all([import('../lib/setup-key.js'), import('../lib/nostr.js')]);
		mountSetup(root, { pubkey, readRelays: () => [...new Set([...(root.dataset.relay ? [root.dataset.relay] : []), ...DEFAULT_RELAYS])] });
	};

	const webln = (): WebLN | undefined => (window as unknown as { webln?: WebLN }).webln;
	const weblnButton = find<HTMLButtonElement>('[data-reg-webln]');
	let toPay = '';
	weblnButton?.addEventListener('click', () => busy(weblnButton, 'Waiting for the extension…', async () => {
		say('');
		// Whether it is paid, the server says.
		try { await webln()?.enable(); await webln()?.sendPayment(toPay); } catch { say('The extension did not pay. You can still scan the code.'); }
	}));

	const showPayment = async (invoice: string, sats: number): Promise<void> => {
		const payStep = screen('pay');
		if (!payStep) return;
		show('pay');
		toPay = invoice;
		// Opened again, the page still knows which name it was.
		if (root.dataset.payNow == undefined) history.replaceState(history.state, '', `${location.pathname}?${new URLSearchParams({ name: address.split('@')[0], domain: domain() })}`);
		if (weblnButton) weblnButton.hidden = !webln();
		const satsLabel = payStep.querySelector<HTMLElement>('[data-reg-sats]');
		if (satsLabel) satsLabel.textContent = sats.toLocaleString('en');
		const wallet = payStep.querySelector<HTMLAnchorElement>('[data-reg-wallet]');
		if (wallet) { wallet.href = `lightning:${invoice}`; wallet.classList.toggle('nc-button-primary', !webln()); }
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
					finish();
					return;
				}
				// Asked again past its end: the last payment may still have been on its way.
				const ends = new Date(data?.invoice?.expiryDate).getTime();
				if (ends && Date.now() > ends + EXPIRY_GRACE_MS) {
					window.clearInterval(polling);
					expired(true);
					if (wait) wait.textContent = 'This invoice expired, and the name with it. Ask for a new one before someone else takes it.';
				} else if (ends && wait) wait.textContent = `Waiting for the payment. The name and this invoice wait for you until ${untilText(ends)}.`;
			} catch { /* try again next tick */ }
		}, 5000);
	};

	// ── The code ──
	const resend = find<HTMLButtonElement>('[data-reg-resend]');
	const resent = find('[data-reg-resent]');
	let waiting = 0;
	const pause = (): void => {
		if (!resend) return;
		let left = RESEND_SECONDS;
		window.clearInterval(waiting);
		const tick = (): void => {
			resend.disabled = left > 0;
			resend.textContent = left > 0 ? `Send it again in ${left} s` : 'Send it again';
			if (left-- <= 0) window.clearInterval(waiting);
		};
		tick();
		waiting = window.setInterval(tick, 1000);
	};
	const showRelays = (sent: unknown): void => {
		const box = find('[data-reg-relays]'), sum = find('[data-reg-relays-sum]'), list = find('[data-reg-relays-list]');
		const relays = (Array.isArray(sent) ? sent : []) as Delivery[];
		if (!box || !sum || !list) return;
		box.hidden = !relays.length;
		sum.textContent = `Sent to ${relays.filter(r => r.ok).length} of ${relays.length} relays`;
		list.replaceChildren(...relays.map(({ relay, ok }) => {
			const row = el('li');
			row.append(el('span', '', relay.replace(/^wss?:\/\//, '')), el('span', '', ok ? 'Delivered' : 'No answer'));
			return row;
		}));
	};
	resend?.addEventListener('click', () => busy(resend, 'Sending…', async () => {
		const data = await postJson(`/login/${encodeURIComponent(pubkey)}`, {});
		if (data.status != 'success') { if (resent) resent.textContent = 'It could not be sent. Wait a minute and try again.'; return; }
		showRelays(data.relays);
		if (resent) resent.textContent = 'Sent. The code before this one no longer works.';
	}).finally(pause));

	const otcButton = find<HTMLButtonElement>('[data-reg-otc-submit]');
	screen('code')?.addEventListener('submit', event => { event.preventDefault(); if (otcButton?.disabled) return; busy(otcButton, 'Looking at it…', async () => {
		const input = find<HTMLInputElement>('#reg-otc');
		const otc = (input?.value || '').trim();
		if (!otc) { say('Paste the code from your Nostr messages.'); input?.focus(); return; }
		say('');
		const data = await postJson('/api/v2/register/validate', { otc, domain: domain(), pubkey, username: address.split('@')[0] });
		if (data.status != 'success') { say(data.message == 'Invalid OTC' ? 'That code did not work. It may be an old one.' : String(data.message || 'That code did not work.')); input?.select(); return; }
		if (data.payment_request) await showPayment(String(data.payment_request), Number(data.satoshi) || 0);
		// Something to pay, and no invoice yet.
		else if (Number(data.satoshi) > 0) say(String(data.message));
		else await finish();
	}); });

	// ── Registering ──
	const submit = async (): Promise<void> => {
		say('');
		const username = clean(nameInput?.value || ''), dom = domain();
		const body = JSON.stringify({ pubkey, username, domain: dom, inviteCode: find<HTMLInputElement>('#reg-invite')?.value.trim() || '', session: way == 'session' });
		const headers: Record<string, string> = {};
		if (way == 'ext' || way == 'bunker' || way == 'new' || way == 'kept' || way == 'typed') {
			const request = {
				kind: 27235,
				created_at: Math.floor(Date.now() / 1000),
				tags: [['method', 'POST'], ['u', location.origin + location.pathname], ['payload', await sha256Hex(body)]],
				content: 'NIP98 auth event - This event is used to check that you can sign with the pubkey you want to register. Will not be published on nostr.',
			};
			if (way == 'bunker') say('Connected. Approve it if your bunker asks you.', 'ok');
			try {
				const signed = way == 'bunker' ? await bunker?.signEvent(request) : way == 'new' ? own?.sign(request) : way == 'typed' ? typed?.sign(request) : way == 'kept' ? (await keptKey(pubkey))?.sign(request) : await signer()?.signEvent(request);
				if (!signed) { if (way == 'kept') say('The key in this browser could not be read.'); return; }
				headers.Authorization = 'Nostr ' + btoa(unescape(encodeURIComponent(JSON.stringify(signed))));
			} catch (error) {
				if (way == 'bunker') throw error;
				say('The extension did not sign the request.');
				return;
			}
		}
		// Kept before asking: with the answer lost, the account could exist and its key not.
		const mine = way == 'typed' ? typed : own;
		const here = !!mine && (await keptKeys()).includes(mine.pubkey);
		if (mine && find<HTMLInputElement>(way == 'typed' ? '[data-reg-typed-keep]' : '[data-reg-keep]')?.checked) kept = await keepKey(mine);
		const data = await postJson('/api/v2/register', body, headers);
		if (mine && kept && data.status != 'success' && !data.lost && !here) { await forgetKey(mine.pubkey); kept = false; }
		if (data.status != 'success') {
			const problem = String(data.message || 'Registration failed.');
			if (way == 'bunker') throw new Error(problem);
			say(problem);
			return;
		}
		// It signs the lists at the end too, and their files until they sign out.
		if (way == 'bunker' && bunker) { setOwnSigner(bunker, true); if (!(await keptKeys()).includes(pubkey)) await bunker.keep(); }

		address = `${username}@${dom}`;
		for (const label of all('[data-reg-address]')) label.textContent = called(username);
		if (data.otc == true) {
			const from = find('[data-reg-from]');
			if (from) from.textContent = String(data.otc_from || '');
			showRelays(data.otc_relays);
			show('code');
			pause();
			return;
		}
		if (data.payment_request) {
			// They may leave for their wallet: the account goes out now, and its address once it works.
			if (wantsPublish()) listsOut ??= publishFirst(false, true);
			await showPayment(String(data.payment_request), Number(data.satoshi) || 0);
			return;
		}
		await finish();
	};

	const withExtension = async (button: HTMLButtonElement): Promise<void> => {
		if (!nameReady(true)) return;
		const nostr = signer();
		if (!nostr) { say('No Nostr extension found in this browser. Use a code instead.'); return; }
		const small = button.querySelector('small');
		const words = small?.textContent || '';
		button.disabled = true;
		if (small) small.textContent = 'Waiting for the extension…';
		try {
			const key = String(await nostr.getPublicKey()).toLowerCase();
			if (!/^[0-9a-f]{64}$/.test(key)) throw new Error();
			way = 'ext';
			pubkey = key;
			showKey(key);
			await submit();
		} catch { say('The extension did not share your key.'); } finally { button.disabled = false; if (small) small.textContent = words; }
	};
	const withKept = async (button: HTMLButtonElement): Promise<void> => {
		if (!nameReady(true)) return;
		way = 'kept';
		pubkey = button.dataset.key || '';
		showKey(pubkey);
		button.disabled = true;
		try { await submit(); } finally { button.disabled = false; }
	};
	for (const button of all<HTMLButtonElement>('[data-reg-way]')) button.addEventListener('click', () => {
		if (button.dataset.regWay == 'kept') { withKept(button); return; }
		const wanted = button.dataset.regWay as Way;
		if (wanted == 'ext') { withExtension(button); return; }
		if (!nameReady(wanted != 'new')) return;
		if (wanted == 'session') { way = 'session'; pubkey = root.dataset.session || ''; button.disabled = true; submit().finally(() => { button.disabled = false; }); return; }
		show(wanted);
		if (wanted == 'bunker') bunkerForm?.again();
	});
	for (const button of all('[data-reg-to]')) button.addEventListener('click', () => { bunkerForm?.stop(); show(button.dataset.regTo || 'start'); });
	const bunkerBox = find('[data-bunker]');
	const bunkerForm = !bunkerBox ? null : wireBunker(bunkerBox, {
		msg, say, last: 'Register with your last bunker',
		use: async (connected, key) => {
			way = 'bunker';
			bunker = connected;
			pubkey = key;
			showKey(key);
			await submit();
		},
	});

	// Too expensive, or a mistake. The first one is let go when another is taken.
	find('[data-reg-other]')?.addEventListener('click', () => {
		window.clearInterval(polling);
		show('start');
		nameInput?.select();
		check();
	});

	screen('start')?.addEventListener('submit', event => {
		event.preventDefault();
		if (own) { toSave(); return; }
		if (find('[data-reg-fresh]')) { if (nameReady()) create?.click(); return; }
		// Enter on the name goes on to the question.
		if (nameReady()) all('[data-reg-ways] [data-reg-way]').find(button => !button.hidden)?.focus();
	});
	const sendButton = find<HTMLButtonElement>('[data-reg-send]');
	screen('key')?.addEventListener('submit', event => {
		event.preventDefault();
		if (sendButton?.disabled) return;
		const text = (keyInput?.value || '').trim();
		// A private key never leaves the browser.
		if (/^(nsec|ncryptsec)1/i.test(text)) { if (keyInput) keyInput.value = ''; say('That is your private key. Use the one that starts with npub, or "Use my private key instead".'); keyInput?.focus(); return; }
		const hex = readKey(text);
		if (!hex) { say('That public key does not look right. It starts with npub.'); keyInput?.focus(); return; }
		way = 'key';
		pubkey = hex;
		busy(sendButton, 'Sending…', submit);
	});
	const typedGo = find<HTMLButtonElement>('[data-reg-typed-go]');
	screen('typed')?.addEventListener('submit', event => {
		event.preventDefault();
		if (typedGo?.disabled) return;
		busy(typedGo, 'Registering…', async () => {
			const input = find<HTMLInputElement>('#reg-typed');
			const key = (await import('../lib/new-key.js')).keyFromNsec((input?.value || '').trim());
			if (!key) { say('That is not a private key. It starts with nsec1.'); input?.focus(); return; }
			typed?.wipe();
			typed = key;
			way = 'typed';
			pubkey = key.pubkey;
			showKey(pubkey);
			await submit();
			if (input && screen('typed')?.hidden) input.value = '';
		});
	});
	screen('save')?.addEventListener('submit', event => {
		event.preventDefault();
		if (!saved?.checked || finishButton?.disabled) return;
		busy(finishButton, 'Registering…', submit);
	});
	// A new invoice for the same registration.
	const renew = find<HTMLButtonElement>('[data-reg-again]');
	renew?.addEventListener('click', () => busy(renew, 'Asking for it…', async () => { if (way == 'bunker') await bunkerForm?.again(); else await submit(); }));

	if (root.dataset.session) showKey(root.dataset.session);
	// They come back to pay for a name that waits for them.
	if (root.dataset.payNow != undefined) loaded.then(() => { way = 'session'; pubkey = root.dataset.session || ''; return submit(); });

	// Extensions show up a moment after the page.
	const lookForExtension = (): void => {
		if (!signer()) return;
		for (const button of all('[data-reg-way="ext"]')) button.hidden = false;
	};
	for (const ms of [0, 300, 1200, 3000]) window.setTimeout(lookForExtension, ms);

	// Made here before, and left without paying or signing in.
	const keptButton = find<HTMLButtonElement>('[data-reg-way="kept"]');
	if (keptButton) keptKeys().then(keys => keys.forEach((key, i) => {
		const button = i ? keptButton.cloneNode(true) as HTMLButtonElement : keptButton;
		const npub = npubEncode(key), small = button.querySelector('small');
		button.dataset.key = key;
		if (small) small.textContent = `${npub.slice(0, 12)}…${npub.slice(-6)}`;
		button.hidden = false;
		if (!i) return;
		button.addEventListener('click', () => { withKept(button); });
		keptButton.after(button);
	}));

	// From Tools, with the key made there.
	import('../lib/key-handoff.js').then(async ({ takeKey }) => {
		const nsec = await takeKey();
		if (!nsec) return;
		const { keyFromNsec } = await import('../lib/new-key.js');
		const key = keyFromNsec(nsec);
		if (key) useOwn(key);
	});
};

export { initRegister };
