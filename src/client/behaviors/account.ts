/**
 * Your account (/account and its pages, but the files). The server
 * renders the addresses, storage and balance; this adds what each page has of:
 *   - the plan band: adding funds over Lightning (amount, invoice, paid) and
 *     paying extra storage from the balance, both behind a button press;
 *   - the name and picture from the key's Nostr profile (kind 0);
 *   - the password of the site (lib/account-password.ts);
 *   - Lightning forwarding, saved on the server (PUT / DELETE /api/v2/lightningaddress);
 *   - what lives on Nostr: the profile, relay and file server editors, signed with the browser
 *     extension or an nsec typed in the page, and "Your identity" on the home (lib/identity.ts, lib/add-to-nostr.ts);
 *   - bringing notes and files here from elsewhere (lib/bring-notes.ts, lib/bring-files.ts).
 */
import { confirmAction } from '../lib/confirm.js';
import { swapAccountSide } from '../lib/account-side.js';
import { drawInvoice } from '../lib/qr.js';
import { paintProfile } from '../lib/profile-head.js';
import { untilText } from '../lib/until.js';
import { DEFAULT_RELAYS, clean, countFollowers, countFollowing, hasBunker, hasOwnSigner, newest, signer, type Kind0 } from '../lib/nostr.js';

// ── Plan band: add funds and pay storage from the balance ─────────────
// POST /api/v2/account/deposit { amount } -> { status, payment_request, payment_hash, expires_at (unix seconds) }
// POST /api/v2/account/storage/pay { amount } -> { status, message }; amount is the due the page showed, so a stale page can't pay a different sum.
interface Deposit { status: string; message?: string; payment_request: string; payment_hash: string; expires_at: number }

const POLL_MS = 3000;

const mountPlan = (plan: HTMLElement): void => {
	const flow = plan.querySelector<HTMLElement>('[data-plan-flow]');
	const state = plan.querySelector<HTMLElement>('[data-plan-state]');
	const say = (text: string, kind = ''): void => { if (state) { state.textContent = text; if (kind) state.dataset.state = kind; else delete state.dataset.state; } };
	const sats = (n: number): string => `${n.toLocaleString('en')} sats`;
	const reason = (error: unknown): string => error instanceof Error ? error.message : 'the server did not answer';
	const post = async (url: string, body: object): Promise<Record<string, unknown>> => {
		const response = await fetch(url, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
		const data = await response.json().catch(() => ({}));
		if (data.status != 'success') throw new Error(data.message || `The server answered ${response.status}`);
		return data;
	};

	// After a payment the server renders the band again and the changed parts
	// are swapped in: numbers, meter and notices keep one template, the EJS.
	const refresh = async (): Promise<void> => {
		const response = await fetch(location.pathname + location.search, { credentials: 'include' });
		if (!response.ok) throw new Error(`The server answered ${response.status}`);
		const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
		swapAccountSide(doc);
		const fresh = doc.querySelector<HTMLElement>('[data-acct-plan]');
		if (!fresh) return;
		for (const name of ['tone', 'due', 'canPay'] as const) {
			if (fresh.dataset[name] != undefined) plan.dataset[name] = fresh.dataset[name];
			else delete plan.dataset[name];
		}
		for (const part of plan.querySelectorAll<HTMLElement>('[data-acct-swap]')) {
			const next = fresh.querySelector(`[data-acct-swap="${part.dataset.acctSwap}"]`);
			if (next) part.replaceWith(document.importNode(next, true));
		}
		syncOpeners();
	};
	const balance = (): number => Number(plan.querySelector<HTMLElement>('[data-acct-balance]')?.dataset.acctBalance) || 0;

	// Paying is always a button press with the sum on it; nothing is charged on its own.
	const pay = async (button: HTMLButtonElement): Promise<void> => {
		const due = Number(plan.dataset.due) || 0;
		if (!due) return;
		button.disabled = true;
		say('Paying…');
		try {
			await post('/api/v2/account/storage/pay', { amount: due });
			closeFlow();
			await refresh();
			say(`Paid ${sats(due)} from your balance. Uploads are on again.`, 'ok');
		} catch (error) {
			say(`Not paid: ${reason(error)}.`, 'bad');
			button.disabled = false;
		}
	};

	// ── Get more space ──
	const space = (): HTMLFormElement | null => plan.querySelector<HTMLFormElement>('[data-space]');
	const chosen = (): { gb: number, price: number } | null => {
		const input = space()?.querySelector<HTMLInputElement>('input[name="space"]:checked');
		return input ? { gb: Number(input.value), price: Number(input.dataset.price) } : null;
	};
	// The button says what it does: buy it, or first add what the balance lacks.
	const paintSpace = (): void => {
		const buy = space()?.querySelector<HTMLButtonElement>('[data-space-buy]');
		const offer = chosen();
		if (!buy || !offer) return;
		const short = offer.price > balance();
		buy.textContent = !short ? `Buy ${offer.gb} GB for ${sats(offer.price)}` : flow ? `Add funds first: you need ${sats(offer.price)}` : `You need ${sats(offer.price)} in your balance`;
		buy.disabled = short && !flow;
	};
	const toggleSpace = (open: boolean): void => {
		const form = space();
		if (!form) return;
		if (open) { closeFlow(); say(''); }
		form.hidden = !open;
		plan.querySelector('[data-space-open]')?.setAttribute('aria-expanded', String(open));
		if (!open) return;
		paintSpace();
		form.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
		form.querySelector<HTMLInputElement>('input:checked')?.focus({ preventScroll: true });
	};
	plan.addEventListener('change', event => { if ((event.target as Element).matches('input[name="space"]')) paintSpace(); });
	plan.addEventListener('submit', async event => {
		if (event.target != space()) return;
		event.preventDefault();
		const offer = chosen();
		const buy = space()?.querySelector<HTMLButtonElement>('[data-space-buy]');
		if (!offer || !buy) return;
		if (offer.price > balance()) { toggleSpace(false); openFlow(); return; }
		buy.disabled = true;
		say('Paying…');
		try {
			await post('/api/v2/account/storage/pay', { amount: offer.price, gb: offer.gb });
			await refresh();
			toggleSpace(false);
			say(`You have ${offer.gb} GB more for 30 days.`, 'ok');
		} catch (error) {
			say(`Not paid: ${reason(error)}.`, 'bad');
			buy.disabled = false;
		}
	});

	// ── Add funds ──
	const form = flow?.querySelector<HTMLFormElement>('[data-flow-pane="amount"]');
	const custom = flow?.querySelector<HTMLInputElement>('[data-flow-custom]');
	const create = flow?.querySelector<HTMLButtonElement>('[data-flow-create]');
	const qr = flow?.querySelector<HTMLElement>('[data-flow-qr]');
	const code = flow?.querySelector<HTMLElement>('[data-flow-invoice]');
	const copy = flow?.querySelector<HTMLButtonElement>('[data-flow-copy]');
	const open = flow?.querySelector<HTMLAnchorElement>('[data-flow-open]');
	const back = flow?.querySelector<HTMLButtonElement>('[data-flow-back]');
	const waitText = flow?.querySelector<HTMLElement>('[data-flow-wait-text]');
	const payButton = flow?.querySelector<HTMLButtonElement>('[data-flow-pay]');
	const doneButton = flow?.querySelector<HTMLButtonElement>('[data-flow-done]');
	const title = flow?.querySelector<HTMLElement>('[data-flow-title]');
	const flowError = flow?.querySelector<HTMLElement>('[data-flow-error]');
	// Amount and invoice errors show under the fields, not at the foot of the band.
	const sayFlow = (text: string): void => { if (flowError) flowError.textContent = text; };
	let amount = Number(flow?.querySelector<HTMLElement>('[data-flow-preset][aria-pressed="true"]')?.dataset.flowPreset) || 0;
	let ticker = 0;
	let poll = 0;

	const syncOpeners = (): void => {
		for (const opener of plan.querySelectorAll('[data-plan-open]')) opener.setAttribute('aria-expanded', String(!!flow && !flow.hidden));
	};
	const stop = (): void => { window.clearInterval(ticker); window.clearInterval(poll); };
	const setAmount = (n: number): void => {
		amount = n;
		for (const node of flow?.querySelectorAll('[data-flow-amount]') || []) node.textContent = n > 0 ? n.toLocaleString('en') : '…';
	};
	const show = (step: 'amount' | 'invoice' | 'paid'): void => {
		if (!flow) return;
		for (const pane of flow.querySelectorAll<HTMLElement>('[data-flow-pane]')) pane.hidden = pane.dataset.flowPane != step;
		for (const item of flow.querySelectorAll<HTMLElement>('[data-flow-step]')) {
			if (item.dataset.flowStep == step) item.setAttribute('aria-current', 'step');
			else item.removeAttribute('aria-current');
		}
	};
	const openFlow = (): void => {
		if (!flow) return;
		toggleSpace(false);
		stop();
		show('amount');
		sayFlow('');
		flow.hidden = false;
		syncOpeners();
		say('');
		flow.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
		title?.focus({ preventScroll: true });
	};
	const closeFlow = (): void => {
		if (!flow) return;
		stop();
		flow.hidden = true;
		syncOpeners();
	};

	const showInvoice = async (deposit: Deposit): Promise<void> => {
		if (!flow) return;
		delete flow.dataset.expired;
		if (code) code.textContent = deposit.payment_request;
		if (copy) { copy.dataset.copy = deposit.payment_request; copy.hidden = false; }
		if (open) { open.href = `lightning:${deposit.payment_request}`; open.hidden = false; }
		if (back) back.textContent = 'Change amount';
		show('invoice');
		title?.focus({ preventScroll: true });
		if (qr) await drawInvoice(qr, deposit.payment_request);

		// Until when it can be paid; once it lapses, a new one is a click away.
		const expires = Number(deposit.expires_at) * 1000;
		const tick = (): void => {
			const left = Math.max(0, Math.round((expires - Date.now()) / 1000));
			if (left > 0) {
				if (waitText) waitText.textContent = `Waiting for the payment. The invoice is good until ${untilText(expires)}.`;
				return;
			}
			stop();
			flow.dataset.expired = '';
			if (waitText) waitText.textContent = 'This invoice expired. Nothing was charged.';
			if (open) open.hidden = true;
			if (copy) copy.hidden = true;
			if (back) back.textContent = 'New invoice';
		};
		tick();
		ticker = window.setInterval(tick, 1000);

		poll = window.setInterval(async () => {
			try {
				const response = await fetch(`/api/v2/payments/invoices/${encodeURIComponent(deposit.payment_request)}`);
				const data = await response.json();
				if (data && data.invoice && data.invoice.isPaid == true) await paid();
			} catch { /* next tick tries again */ }
		}, POLL_MS);
	};

	const paid = async (): Promise<void> => {
		stop();
		try { await refresh(); } catch { /* the confirmation still stands; a reload shows the new numbers */ }
		const due = Number(plan.dataset.due) || 0;
		const balanceNode = flow?.querySelector('[data-flow-balance]');
		if (balanceNode) balanceNode.textContent = sats(balance());
		// Still over the quota and now able to pay: offer it, it is the reason they topped up.
		const canPay = plan.dataset.canPay != undefined && due > 0;
		if (payButton) { payButton.hidden = !canPay; payButton.disabled = false; payButton.textContent = `Pay ${sats(due)} with balance`; }
		if (doneButton) doneButton.textContent = canPay ? 'Not now' : 'Done';
		show('paid');
		title?.focus({ preventScroll: true });
	};

	form?.addEventListener('submit', async event => {
		event.preventDefault();
		if (!create) return;
		if (!(amount > 0)) {
			custom?.setAttribute('aria-invalid', 'true');
			sayFlow('Write how many sats to add.');
			custom?.focus();
			return;
		}
		create.disabled = true;
		sayFlow('');
		try {
			const deposit = await post('/api/v2/account/deposit', { amount }) as unknown as Deposit;
			if (!deposit.payment_request) throw new Error('No invoice came back');
			await showInvoice(deposit);
		} catch (error) {
			sayFlow(`No invoice: ${reason(error)}.`);
		} finally { create.disabled = false; }
	});
	custom?.addEventListener('input', () => {
		custom.removeAttribute('aria-invalid');
		sayFlow('');
		const n = parseInt(custom.value.replace(/\D/g, ''), 10) || 0;
		for (const preset of flow?.querySelectorAll('[data-flow-preset]') || []) preset.setAttribute('aria-pressed', 'false');
		setAmount(n);
	});

	plan.addEventListener('click', event => {
		const button = (event.target as Element).closest<HTMLButtonElement>('button');
		if (!button || !plan.contains(button)) return;
		if (button.matches('[data-space-open]')) toggleSpace(space()?.hidden != false);
		else if (button.matches('[data-space-close]')) toggleSpace(false);
		else if (button.matches('[data-plan-pay]')) pay(button);
		else if (button.matches('[data-plan-open]')) openFlow();
		else if (button.matches('[data-plan-close]')) closeFlow();
		else if (button.matches('[data-flow-back]')) { stop(); show('amount'); custom?.focus(); }
		else if (button.dataset.flowPreset) {
			for (const preset of flow?.querySelectorAll('[data-flow-preset]') || []) preset.setAttribute('aria-pressed', String(preset == button));
			if (custom) { custom.value = ''; custom.removeAttribute('aria-invalid'); }
			setAmount(Number(button.dataset.flowPreset));
		}
	});
	// "Add funds" and "Get more space" in the side menu, from any page of the account.
	const fromHash = (): void => {
		const asked = location.hash;
		if (asked != '#funds' && asked != '#space') return;
		history.replaceState(history.state, '', location.pathname + location.search);
		if (asked == '#space') toggleSpace(true);
		else if (flow?.hidden) openFlow(); else title?.focus();
	};
	window.addEventListener('hashchange', fromHash);
	fromHash();
	flow?.addEventListener('keydown', event => { if (event.key == 'Escape' && flow.querySelector('[data-flow-pane="amount"]:not([hidden])')) closeFlow(); });
};

// ── Invites: a new one goes on top of its list, ready to copy ─────────
// Who signs in without an address is told once. Closed, the section below says it.
const mountStart = (notice: HTMLElement, root: HTMLElement, pubkey: string): void => {
	const key = `address-later:${pubkey}`;
	const section = root.querySelector<HTMLElement>('[data-acct-noaddress]');
	const show = (on: boolean): void => { notice.hidden = !on; if (section) section.hidden = on; };
	let later = false;
	try { later = localStorage.getItem(key) == '1'; } catch { /* shown */ }
	show(!later);
	notice.querySelector('[data-acct-start-close]')?.addEventListener('click', () => {
		show(false);
		try { localStorage.setItem(key, '1'); } catch { /* not kept */ }
	});
};

const mountInvites = (section: HTMLElement): void => {
	const button = section.querySelector<HTMLButtonElement>('[data-invite-new]');
	const left = section.querySelector<HTMLElement>('[data-invite-left]');
	const list = section.querySelector<HTMLElement>('[data-invite-list]');
	const template = section.querySelector<HTMLTemplateElement>('[data-invite-row]');
	if (!button || !left || !list || !template) return;
	button.addEventListener('click', async () => {
		button.disabled = true;
		try {
			const response = await fetch('/api/v2/account/invites', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address: Number(section.dataset.invites) }) });
			const data = await response.json().catch(() => ({}));
			if (data.status != 'success') throw new Error(data.message || 'The invite could not be made, try again');
			const row = template.content.firstElementChild?.cloneNode(true) as HTMLElement;
			const code = row.querySelector<HTMLElement>('[data-code]');
			const copy = row.querySelector<HTMLElement>('[data-copy]');
			if (code) code.textContent = data.code;
			if (copy) copy.dataset.copy = data.link;
			list.prepend(row);
			copy?.focus();
			const rest = Math.max(0, Number(left.dataset.left) - 1);
			left.dataset.left = String(rest);
			left.textContent = rest == 0 ? 'You have none left to make.' : `You can make ${rest} more.`;
		} catch (error) {
			left.textContent = error instanceof Error ? error.message : 'The invite could not be made, try again';
		}
		button.disabled = Number(left.dataset.left) == 0;
	});
};

// ── Your identity: what the key says of itself on Nostr ───────────────
const IDENTITY = { address: 0, relay: 10002, blossom: 10063 } as const;

const mountIdentity = async (section: HTMLElement, root: HTMLElement, { pubkey, addresses, readRelays, kept }: { pubkey: string, addresses: string[], readRelays: () => string[], kept: Promise<boolean> }): Promise<void> => {
	const put = (node: HTMLElement | null, text: string): void => { if (node) { node.textContent = text; node.classList.remove('nc-wait'); } };
	// Extensions inject window.nostr a moment after load.
	window.setTimeout(async () => {
		await kept;
		const [now, note] = hasBunker() ? ['In your bunker', 'It may ask you before signing.']
			: hasOwnSigner() ? ['Kept in this browser', 'Until you sign out. Save it before that.']
			: signer() ? ['In your browser extension', 'It asks you before signing.']
				: ['No extension in this browser', 'You can still type your key when you edit.'];
		put(section.querySelector('[data-id-signer]'), now);
		put(section.querySelector('[data-id-signer-note]'), note);
	}, 600);

	const [{ describe }, { readLatest }, { keyOfAddress }, { mountAddToNostr }] = await Promise.all([import('../lib/identity.js'), import('../lib/replaceable.js'), import('../lib/nip05.js'), import('../lib/add-to-nostr.js')]);
	let turn = 0;
	const paint = async (): Promise<void> => {
		const mine = ++turn;
		const { events, sure } = await readLatest(pubkey, Object.values(IDENTITY), readRelays());
		if (mine != turn) return;
		for (const row of Object.keys(IDENTITY) as (keyof typeof IDENTITY)[]) {
			const node = section.querySelector<HTMLElement>(`[data-id-row="${row}"]`);
			if (!node) continue;
			const line = describe(row, events.get(IDENTITY[row]), sure, node.dataset.ours || '');
			const value = node.querySelector<HTMLElement>('[data-id-value]'), note = node.querySelector<HTMLElement>('[data-id-note]');
			const add = node.querySelector<HTMLElement>('[data-nostr-add]');
			put(value, line.value);
			put(note, line.note);
			if (add) add.hidden = line.ours;
			if (row != 'address' || !line.value.includes('@') || !note) continue;
			// Any of theirs here is known already. For the rest its own domain is asked.
			const here = addresses.some(address => address.toLowerCase() == line.value.toLowerCase());
			const key = here ? pubkey : await keyOfAddress(line.value);
			if (mine != turn) return;
			const says = key == pubkey ? 'Points to this key' : key ? 'Points to another key' : 'Its domain does not know this key, or did not answer';
			note.textContent = [says, line.note].filter(Boolean).join('. ');
			// It works already: changing it is up to them.
			add?.classList.toggle('nc-button-primary', key != pubkey);
			node.toggleAttribute('data-warn', !!key && key != pubkey);
		}
	};
	mountAddToNostr(root, { pubkey, readRelays, onAdded: () => { paint(); } });
	await paint();
};

const initAccount = (): void => {
	for (const section of document.querySelectorAll<HTMLElement>('[data-invites]')) mountInvites(section);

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
		paintProfile(root, profile, addresses);
	};
	try {
		const cached = JSON.parse(localStorage.getItem('profileData') || 'null');
		if (cached && typeof cached == 'object' && cached.pubkey == pubkey) showProfile(cached);
	} catch { /* no cache */ }
	const banner = $('[data-pf-banner]');
	if (banner && !banner.classList.contains('has-media')) banner.dataset.wait = '';
	if ($('[data-acct-avatar]')) newest(readRelays(), 0, pubkey).then(event => {
		if (banner) delete banner.dataset.wait;
		if (!event) return;
		try {
			const profile = JSON.parse(event.content);
			if (!profile || typeof profile != 'object') return;
			showProfile(profile);
			try { localStorage.setItem('profileData', JSON.stringify({ ...profile, pubkey })); } catch { /* blocked */ }
		} catch { /* not JSON */ }
	});

	const showCount = (selector: string, count: number | null): void => {
		const target = $(selector);
		if (!target) return;
		target.classList.remove('nc-wait');
		if (count == null) target.parentElement?.remove();
		else target.textContent = count.toLocaleString('en');
	};
	if ($('[data-acct-followers]')) {
		countFollowers(pubkey, count => showCount('[data-acct-followers]', count));
		countFollowing(readRelays(), pubkey).then(count => showCount('[data-acct-following]', count));
	}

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
			if (!await confirmAction('Stop forwarding?', 'Payments to your address here will have nowhere to go until you set a Lightning address again.', 'Stop forwarding')) return;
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

	// Its figures are drawn by the server.
	document.addEventListener('files-changed', () => location.reload());

	const offers = $('[data-offers]');
	if (offers) import('../lib/address-offers.js').then(m => m.mountOffers(offers)).catch(e => console.error('offers script failed', e));

	const password = $('[data-acct-password]');
	if (password) import('../lib/account-password.js').then(m => m.mountPassword(password)).catch(e => console.error('password script failed', e));

	// ── Plan band ─────────────────────────────────────────────────────
	const plan = $('[data-acct-plan]');
	if (plan) mountPlan(plan);

	// ── What lives on Nostr: profile, relays, file servers ──────────────────────────
	const kept = import('../lib/account-key.js').then(m => m.mountAccountKey(document, pubkey, addresses[0]?.split('@')[0] || '')).catch(() => false)
		.then(async here => { if (!here) await import('../lib/use-bunker.js').then(m => m.useBunker(pubkey)).catch(() => false); return here; });
	const nsecRow = $('[data-acct-nsec-row]');
	const nsecInput = $<HTMLInputElement>('#acct-nsec');
	const signerState = $('[data-acct-signer]');
	const needKey = (): void => { if (nsecRow) { nsecRow.hidden = false; nsecInput?.focus(); } };
	const nsec = (): string => nsecInput?.value || '';
	const start = async (): Promise<void> => {
		// Extensions inject window.nostr a moment after load: give them that moment.
		window.setTimeout(async () => {
			await kept;
			if (!signerState) return;
			if (hasBunker()) signerState.textContent = 'Signing with your bunker. Have it at hand, it may ask you.';
			else if (hasOwnSigner()) signerState.textContent = 'Signing with the key this browser keeps for you.';
			else if (signer()) signerState.textContent = 'Signing with your browser extension.';
			else { signerState.textContent = 'No Nostr browser extension found. You can sign with your nsec instead, or install one (nos2x, Alby).'; if (nsecRow) nsecRow.hidden = false; }
		}, 600);
		const form = $<HTMLFormElement>('[data-pf-form]');
		if (form) {
			const { mountProfileForm } = await import('../lib/profile-form.js');
			mountProfileForm(form, { pubkey, readRelays, addresses, nsec, needKey, onSaved: profile => {
				showProfile(profile);
				try { localStorage.setItem('profileData', JSON.stringify({ ...profile, pubkey })); } catch { /* blocked */ }
			} });
		}
		const relays = $('[data-acct-relays]');
		if (relays) (await import('../lib/relay-list.js')).mountRelayList(relays, { pubkey, owner: true, readRelays, nsec, needKey });
		const servers = $('[data-acct-servers]');
		if (servers) (await import('../lib/server-list.js')).mountServerList(servers, { pubkey, readRelays, nsec, needKey });
		const notes = $('[data-bring-notes]');
		if (notes) (await import('../lib/bring-notes.js')).mountBringNotes(notes, { pubkey, ours: [notes.dataset.ours || '', serverRelay], readRelays });
		const files = $('[data-bring-files]');
		if (files) (await import('../lib/bring-files.js')).mountBringFiles(files, { pubkey, ours: files.dataset.ours || '', readRelays, nsec, needKey });
	};
	if ($('[data-acct-nostr]')) start();
	const notice = $('[data-acct-start]');
	if (notice) mountStart(notice, root, pubkey);
	const identity = $('[data-identity]');
	if (identity) mountIdentity(identity, root, { pubkey, addresses, readRelays, kept });
	// Where the profile used to be.
	if ($('[data-acct-avatar]') && location.hash == '#nostr') location.replace('/account/profile');
};

export { initAccount };
