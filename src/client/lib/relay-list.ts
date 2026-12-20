/**
 * A person's relay list (kind 10002 read/write, kind 10050 inbox) as cards
 * with NIP-11 info and a reachability dot. Read-only on the public profile;
 * on the account page the owner adds, removes and toggles relays and
 * publishes both lists signed with their key.
 *
 * Markup it fills, inside `root`:
 *   [data-rl-list]  the <ul> of cards          [data-rl-state]       status line
 *   [data-rl-add]   form with an <input> (owner) [data-rl-save]        publish button (owner)
 *                                               [data-rl-save-state]  publish status (owner)
 */
import { el } from './dom.js';
import { DEFAULT_RELAYS, normRelay, publish, query, reachable, relayInfo, signEvent } from './nostr.js';

interface Relay { url: string; read: boolean; write: boolean; inbox: boolean; removed: boolean; name: string; description: string; nips: number[]; ping: number | null; online: boolean | null }

interface RelayListOptions {
	pubkey: string;
	owner: boolean;
	// Where to look for the lists, and always published to as well.
	readRelays: () => string[];
	// The nsec typed in the page, or '' to use the extension.
	nsec?: () => string;
	// Called when signing needs a key and there is no extension.
	needKey?: () => void;
	onCount?: (count: number) => void;
}

const blank = (url: string): Relay => ({ url, read: false, write: false, inbox: false, removed: false, name: '', description: '', nips: [], ping: null, online: null });

/** The newest 10002 and 10050 of a key, merged by relay address. */
const fetchRelayList = async (pubkey: string, sources: string[]): Promise<{ relays: Relay[], fromUser: boolean }> => {
	const events = await query(sources, { kinds: [10002, 10050], authors: [pubkey], limit: 4 });
	const [general, inbox] = [10002, 10050].map(kind => events.filter(e => e.kind == kind && e.pubkey == pubkey).sort((a, b) => b.created_at - a.created_at)[0]);
	const byUrl = new Map<string, Relay>();
	const add = (url: string): Relay => {
		const key = normRelay(url);
		let relay = byUrl.get(key);
		if (!relay) { relay = blank(key); byUrl.set(key, relay); }
		return relay;
	};
	for (const tag of general?.tags || []) {
		if (tag[0] != 'r' || !/^wss?:\/\//.test(tag[1] || '')) continue;
		const relay = add(tag[1]);
		if (tag[2] == 'read') relay.read = true;
		else if (tag[2] == 'write') relay.write = true;
		else { relay.read = true; relay.write = true; }
	}
	for (const tag of inbox?.tags || []) if (tag[0] == 'relay' && /^wss?:\/\//.test(tag[1] || '')) add(tag[1]).inbox = true;
	const relays = [...byUrl.values()];
	return { relays, fromUser: relays.length > 0 };
};

const describe = async (relay: Relay): Promise<void> => {
	const [status, info] = await Promise.all([reachable(relay.url), relay.name ? Promise.resolve(null) : relayInfo(relay.url)]);
	relay.online = status.online;
	relay.ping = status.ping;
	if (info) { relay.name = info.name; relay.description = info.description; relay.nips = info.nips; }
};

/** Renders the list into `root` and, for the owner, wires editing and publishing. */
const mountRelayList = async (root: HTMLElement, options: RelayListOptions): Promise<void> => {
	const list = root.querySelector<HTMLElement>('[data-rl-list]');
	const state = root.querySelector<HTMLElement>('[data-rl-state]');
	if (!list || !state) return;
	const { owner } = options;

	state.textContent = 'Loading relays…';
	let { relays, fromUser } = await fetchRelayList(options.pubkey, options.readRelays());
	if (!fromUser) {
		if (owner) {
			relays = DEFAULT_RELAYS.map(url => ({ ...blank(url), read: true, write: true }));
			state.textContent = 'No relay list published yet. These defaults are a start: edit them and publish to make them yours.';
		} else state.textContent = 'This account has not published a relay list.';
	} else state.textContent = '';
	options.onCount?.(fromUser ? relays.length : 0);

	const card = (relay: Relay): HTMLLIElement => {
		const li = el('li', 'nc-rl');
		if (relay.removed) li.dataset.removed = '';
		const head = el('div', 'nc-rl-head');
		const dot = el('span', 'nc-rl-dot');
		dot.dataset.state = relay.online == null ? 'checking' : relay.online ? ((relay.ping || 0) < 500 ? 'fast' : 'slow') : 'down';
		dot.title = relay.online == null ? 'Checking' : relay.online ? `Online, ${relay.ping} ms` : 'Not reachable';
		head.append(dot, el('span', 'nc-rl-name', relay.name || relay.url.replace(/^wss?:\/\//, '')));
		if (relay.online) head.append(el('span', 'nc-rl-ping', `${relay.ping} ms`));
		if (owner) {
			const remove = el('button', 'nc-rl-act' + (relay.removed ? '' : ' nc-rl-act-danger'), relay.removed ? 'Undo' : 'Remove');
			remove.type = 'button';
			remove.setAttribute('aria-label', `${relay.removed ? 'Keep' : 'Remove'} ${relay.url}`);
			remove.addEventListener('click', () => { relay.removed = !relay.removed; li.replaceWith(card(relay)); });
			head.append(remove);
		}
		li.append(head);
		const flags = el('div', 'nc-rl-flags');
		for (const [key, label] of [['read', 'Read'], ['write', 'Write'], ['inbox', 'Inbox']] as const) {
			if (owner) {
				const toggle = el('button', 'nc-rl-flag', label);
				toggle.type = 'button';
				toggle.setAttribute('aria-pressed', relay[key] ? 'true' : 'false');
				toggle.disabled = relay.removed;
				toggle.addEventListener('click', () => { relay[key] = !relay[key]; toggle.setAttribute('aria-pressed', relay[key] ? 'true' : 'false'); });
				flags.append(toggle);
			} else if (relay[key]) flags.append(el('span', 'nc-rl-flag', label));
		}
		li.append(flags);
		if (relay.description) li.append(el('p', 'nc-rl-desc', relay.description));
		const foot = el('div', 'nc-rl-foot');
		const url = el('button', 'nc-rl-url nc-mono', relay.url);
		url.type = 'button';
		url.title = 'Copy address';
		url.addEventListener('click', async () => { try { await navigator.clipboard.writeText(relay.url); url.textContent = 'Copied'; window.setTimeout(() => { url.textContent = relay.url; }, 1400); } catch { /* blocked */ } });
		foot.append(url);
		if (relay.nips.length) foot.append(el('span', 'nc-rl-nips', `NIPs ${relay.nips.join(', ')}`));
		li.append(foot);
		return li;
	};

	const render = (): void => {
		list.replaceChildren(...relays.map(card));
		if (fromUser) options.onCount?.(relays.filter(r => !r.removed).length);
	};
	render();
	const probe = async (): Promise<void> => { await Promise.all(relays.map(describe)); render(); };
	probe();
	window.setInterval(() => { if (!document.hidden && root.offsetParent) probe(); }, 30000);

	if (!owner) return;

	const addForm = root.querySelector<HTMLFormElement>('[data-rl-add]');
	addForm?.addEventListener('submit', async event => {
		event.preventDefault();
		const input = addForm.querySelector<HTMLInputElement>('input');
		if (!input) return;
		let value = input.value.trim();
		if (!value) return;
		if (!/^wss?:\/\//.test(value)) value = `wss://${value}`;
		try { new URL(value); } catch { input.setCustomValidity('Not a relay address'); input.reportValidity(); return; }
		input.setCustomValidity('');
		value = normRelay(value);
		if (relays.some(r => r.url == value)) { input.value = ''; return; }
		const relay: Relay = { ...blank(value), read: true, write: true };
		relays.unshift(relay);
		input.value = '';
		render();
		await describe(relay);
		render();
	});

	const save = root.querySelector<HTMLButtonElement>('[data-rl-save]');
	const saveState = root.querySelector<HTMLElement>('[data-rl-save-state]');
	save?.addEventListener('click', async () => {
		if (!saveState) return;
		const keep = relays.filter(r => !r.removed);
		const general = keep.filter(r => r.read || r.write).map(r => r.read && r.write ? ['r', r.url] : ['r', r.url, r.read ? 'read' : 'write']);
		const inbox = keep.filter(r => r.inbox).map(r => ['relay', r.url]);
		if (general.length == 0) { saveState.textContent = 'Keep at least one relay to read from or write to.'; return; }
		const nsec = options.nsec?.() || '';
		if (!(window as unknown as { nostr?: unknown }).nostr && !nsec) {
			options.needKey?.();
			saveState.textContent = 'Publishing needs your signer: a Nostr browser extension, or your nsec in the field above.';
			return;
		}
		save.disabled = true;
		saveState.textContent = 'Signing…';
		try {
			const targets = [...new Set([...keep.filter(r => r.write).map(r => r.url), ...options.readRelays()])];
			const events = [await signEvent({ kind: 10002, tags: general, content: '' }, options.pubkey, nsec)];
			if (inbox.length) events.push(await signEvent({ kind: 10050, tags: inbox, content: '' }, options.pubkey, nsec));
			saveState.textContent = 'Publishing…';
			const results = await Promise.all(events.map(e => publish(targets, e)));
			if (!results.every(Boolean)) throw new Error('No relay accepted the list. Nothing changed.');
			relays = keep;
			fromUser = true;
			render();
			saveState.textContent = 'Relay list published.';
		} catch (error) {
			saveState.textContent = error instanceof Error ? error.message : 'Could not publish the list.';
		} finally { save.disabled = false; }
	});
};

export type { Relay };
export { fetchRelayList, mountRelayList };
