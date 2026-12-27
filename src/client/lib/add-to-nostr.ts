/**
 * "Add to Nostr", on the account home and on the public one: puts this server
 * on the person's media server list (kind 10063) or relay list (10002), or its
 * address on their profile (kind 0). The dialog shows the result before
 * anything is signed.
 *
 * Markup: [data-nostr-add="blossom|relay|address"] buttons with data-value,
 * and the dialog of components/account-add.ejs.
 */
import { waiting } from './skeleton.js';
import { el } from './dom.js';
import { addRelay, addServer, hostKey, isPublicHost, readAddress, relayUrls, serverUrls, setAddress, type Next } from './nostr-lists.js';
import { signer, type NostrEvent } from './nostr.js';
import { NOT_SURE, publishNext, readLatest, type Current } from './replaceable.js';

type What = 'blossom' | 'relay' | 'address';

const KINDS: Record<What, number> = { blossom: 10063, relay: 10002, address: 0 };
const TEXTS: Record<What, { title: string, page: string, intro: (event?: NostrEvent) => string }> = {
	blossom: { title: 'Add to your media servers', page: '/account/servers', intro: event => serverUrls(event).length ? 'Your list will look like this. Apps upload to the first and look for your files on the rest.' : 'You have no media server list yet. This starts it.' },
	relay: { title: 'Add to your relays', page: '/account/relays', intro: event => relayUrls(event).length ? 'Your list will look like this. Your apps will read from and write to this relay too.' : 'You have no relay list yet. This starts it with the usual relays and ours, so people keep finding you.' },
	address: { title: 'Use this address on your profile', page: '/account/profile', intro: event => !event ? 'You have no Nostr profile yet. This creates one with only your address.' : readAddress(event) ? 'It replaces the address you have now. The rest of your profile stays as it is.' : 'It is added to your profile. The rest stays as it is.' },
};

const has = (what: What, event: NostrEvent | undefined, value: string): boolean =>
	what == 'address' ? readAddress(event).toLowerCase() == value.toLowerCase()
		: (what == 'blossom' ? serverUrls(event) : relayUrls(event)).some(url => hostKey(url) == hostKey(value));

interface AddOptions {
	// The key of whoever is signed in. Without it, the browser extension is asked for one on the first click.
	pubkey: string;
	readRelays: () => string[];
	// Look at once whether the server is already there. Otherwise nobody's relays are read until a click.
	lookFirst?: boolean;
	// With lookFirst: this is on none of the lists we read, and we read enough of them to say so.
	onMissing?: (what: What) => void;
	onAdded?: (what: What) => void;
}

/** Wires the buttons inside `root`. Returns how to open the dialog of one of them without a click, done when it closes. */
const mountAddToNostr = (root: HTMLElement, options: AddOptions): ((what: What) => Promise<void>) => {
	const buttons = [...root.querySelectorAll<HTMLButtonElement>('[data-nostr-add]')];
	const dialog = root.querySelector<HTMLDialogElement>('[data-na-dialog]');
	if (!buttons.length || !dialog) return async () => undefined;
	const $ = <T extends HTMLElement = HTMLElement>(name: string): T => dialog.querySelector(`[data-na-${name}]`) as T;
	const [title, intro, list, order, state, go] = [$('title'), $('intro'), $('list'), $('order'), $('state'), $<HTMLButtonElement>('go')];
	const say = (text: string, link = '', linkText = 'Open that page'): void => {
		state.replaceChildren(text);
		if (link) { const a = el('a', '', linkText); a.href = link; state.append(' ', a); }
	};
	let pubkey = options.pubkey;
	const read = (kinds: number[]): Promise<Current> => readLatest(pubkey, kinds, options.readRelays());
	const whatOf = (button: HTMLButtonElement): What => button.dataset.nostrAdd as What;
	const markDone = (what: What): void => {
		for (const button of buttons) if (whatOf(button) == what) { button.textContent = 'Added'; button.disabled = true; }
		options.onAdded?.(what);
	};

	if (options.lookFirst && pubkey) read([...new Set(buttons.map(button => KINDS[whatOf(button)]))]).then(({ events, sure }) => {
		for (const what of new Set(buttons.map(whatOf))) {
			const value = buttons.find(button => whatOf(button) == what)?.dataset.value || '';
			if (has(what, events.get(KINDS[what]), value)) markDone(what); else if (sure) options.onMissing?.(what);
		}
	});

	let from: HTMLButtonElement | null = null;
	let current: Current | null = null;
	let next: Next | null = null;
	// Each opening of the dialog. What an earlier one was still waiting for no longer counts.
	let turn = 0;

	const preview = (): void => {
		if (!from || !current) return;
		const what = whatOf(from), value = from.dataset.value || '', event = current.events.get(KINDS[what]);
		const first = order.querySelector<HTMLInputElement>('input:checked')?.value == 'first';
		next = what == 'blossom' ? addServer(event, value, first) : what == 'relay' ? addRelay(event, value) : setAddress(event, value);
		intro.textContent = TEXTS[what].intro(event);
		const lines = what == 'address' ? [['', value]] : (next?.tags || []).filter(t => t[0] == (what == 'blossom' ? 'server' : 'r') && t[1]);
		list.replaceChildren(...lines.map(([, line, use], i) => {
			const li = el('li', '', line.replace(/^(https?|wss?):\/\//i, '').replace(/\/+$/, ''));
			if (line == value) li.dataset.mine = '';
			if (what == 'blossom') li.append(el('span', '', i == 0 ? 'Main' : 'Backup'));
			if (what == 'relay' && (use == 'read' || use == 'write')) li.append(el('span', '', use == 'read' ? 'Read only' : 'Write only'));
			return li;
		}));
		if (what == 'address' && readAddress(event)) { const old = el('li', '', readAddress(event)); old.dataset.old = ''; list.prepend(old); }
		// A long list scrolls: what is being added has to be on screen.
		list.querySelector('[data-mine]')?.scrollIntoView({ block: 'nearest' });
	};
	order.addEventListener('change', preview);

	const open = async (button: HTMLButtonElement): Promise<void> => {
		from = button; current = null; next = null; turn++;
		const what = whatOf(button), value = button.dataset.value || '';
		title.textContent = TEXTS[what].title;
		intro.textContent = options.pubkey ? 'Reading what you have on Nostr…' : 'Your browser extension will ask to share your public key.';
		list.replaceChildren();
		order.hidden = true; go.hidden = false; go.disabled = true;
		say('');
		dialog.showModal();
		if (!options.pubkey) {
			const extension = signer();
			const signIn = `/login?next=${encodeURIComponent(TEXTS[what].page)}`;
			if (!extension) { intro.textContent = ''; go.hidden = true; say('This browser has no Nostr extension (Alby or nos2x, for example), and your lists can only change with your signature. You can also sign in and do it from your account.', signIn, 'Sign in'); return; }
			// Asked on every click: extensions hold several keys.
			pubkey = '';
			try { pubkey = String(await extension.getPublicKey()).toLowerCase(); } catch { /* refused, or closed */ }
			if (from != button || !dialog.open) return;
			if (!/^[0-9a-f]{64}$/.test(pubkey)) { intro.textContent = ''; go.hidden = true; say('Your extension did not share your public key, so your lists can\'t be read. Close this and try again, or sign in.', signIn, 'Sign in'); return; }
			intro.textContent = 'Reading what you have on Nostr…';
		}
		const arrived = waiting(list, 'line', what == 'address' ? 1 : 3);
		const found = await read([KINDS[what]]);
		arrived();
		if (from != button || !dialog.open) return;
		const event = found.events.get(KINDS[what]);
		if (!found.sure) { intro.textContent = ''; say(NOT_SURE); return; }
		if (has(what, event, value)) { markDone(what); intro.textContent = 'It is already there. Nothing to do.'; go.hidden = true; return; }
		current = found;
		// A backup unless they say otherwise: where someone's apps upload is theirs to change.
		const last = order.querySelector<HTMLInputElement>('[value="last"]');
		if (last) last.checked = true;
		order.hidden = what != 'blossom' || !serverUrls(event).length;
		preview();
		if (!next) { say('Your current profile can\'t be read, so it was left as it is.'); return; }
		const host = what == 'address' ? value.split('@')[1] || '' : new URL(value).host;
		if (!isPublicHost(host)) { say('This server only answers on this computer or network, so it can\'t go on your public Nostr lists.'); return; }
		if (!signer()) { say('This needs a Nostr browser extension to sign. With your nsec you can do it by hand.', TEXTS[what].page); return; }
		go.disabled = false;
	};
	for (const button of buttons) button.addEventListener('click', () => open(button));

	go.addEventListener('click', async () => {
		if (!from || !current || !next) return;
		const button = from, what = whatOf(button), kind = KINDS[what], mine = turn;
		const still = (): boolean => mine == turn && dialog.open;
		go.disabled = true;
		say('Checking…');
		try {
			// They may have changed it in another app while the dialog was open.
			const latest = await read([kind]);
			if (!still()) return;
			if (!latest.sure) throw new Error(NOT_SURE);
			const changed = latest.events.get(kind)?.id != current.events.get(kind)?.id;
			current = latest;
			if (changed) {
				if (has(what, latest.events.get(kind), button.dataset.value || '')) { markDone(what); dialog.close(); return; }
				preview();
				say('It changed on Nostr in the meantime. This is how it would look now.');
				go.disabled = !next;
				return;
			}
			say('Signing…');
			const done = await publishNext(pubkey, { kind, ...next }, current, '', still);
			if (!done && !still()) return;
			if (!done) throw new Error('No relay accepted it. Nothing changed.');
			markDone(what);
			if (still()) dialog.close();
		} catch (error) {
			if (!still()) return;
			say(error instanceof Error ? error.message : 'It could not be published.');
			go.disabled = false;
		}
	});
	$('cancel').addEventListener('click', () => dialog.close());
	dialog.addEventListener('close', () => { from = null; turn++; });
	return what => new Promise(resolve => {
		const button = buttons.find(b => whatOf(b) == what && !b.disabled);
		if (!button) { resolve(); return; }
		dialog.addEventListener('close', () => resolve(), { once: true });
		open(button);
	});
};

export { mountAddToNostr };
