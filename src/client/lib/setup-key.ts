/**
 * "Set up your key" after registering: the address on the profile (kind 0),
 * this server's relay on the relay list (10002) and its file hosting on the
 * file server list (10063), with one button. Everything is read once, each row
 * says what would change, and only what is ticked is signed.
 *
 * Markup inside `root`: [data-setup="address|relay|blossom"] rows with
 * data-value, a checkbox and [data-setup-note], [data-setup-go] and [data-setup-state].
 */
import { addRelay, addServer, hostKey, isPublicHost, readAddress, relayUrls, serverUrls, setAddress, type Next } from './nostr-lists.js';
import type { NostrEvent } from './nostr.js';
import { NOT_SURE, publishNext, readLatest, type Current } from './replaceable.js';

type What = 'address' | 'relay' | 'blossom';

const KINDS: Record<What, number> = { address: 0, blossom: 10063, relay: 10002 };

/** What a row would change. `next` is null when there is nothing to do or it can't be done. */
const planOf = (what: What, event: NostrEvent | undefined, value: string): { note: string, next: Next | null, tick: boolean } => {
	const host = what == 'address' ? value.split('@')[1] || '' : (() => { try { return new URL(value).host; } catch { return ''; } })();
	if (!isPublicHost(host)) return { note: 'Only works on this computer or network', next: null, tick: false };
	if (what == 'address') {
		const now = readAddress(event), next = setAddress(event, value);
		if (now.toLowerCase() == value.toLowerCase()) return { note: 'Already there', next: null, tick: false };
		if (!next) return { note: 'Your profile can\'t be read, so it stays as it is', next: null, tick: false };
		// Theirs to change: another address is only replaced when they tick it.
		return { note: now ? `Instead of ${now}` : event ? 'On your profile' : 'Starts your profile', next, tick: !now };
	}
	const urls = what == 'relay' ? relayUrls(event) : serverUrls(event);
	if (urls.some(url => hostKey(url) == hostKey(value))) return { note: 'Already there', next: null, tick: false };
	if (what == 'relay') return { note: urls.length ? `With the ${urls.length} you have` : 'With the usual ones, to start your list', next: addRelay(event, value), tick: true };
	return { note: urls.length ? 'As a backup, after yours' : 'Your apps will upload here', next: addServer(event, value, false), tick: true };
};

const mountSetup = async (root: HTMLElement, options: { pubkey: string, readRelays: () => string[] }): Promise<void> => {
	const go = root.querySelector<HTMLButtonElement>('[data-setup-go]'), state = root.querySelector<HTMLElement>('[data-setup-state]');
	const rows = [...root.querySelectorAll<HTMLElement>('[data-setup]')].map(row => ({
		row, what: row.dataset.setup as What, tick: row.querySelector<HTMLInputElement>('input')!, note: row.querySelector<HTMLElement>('[data-setup-note]')!, next: null as Next | null,
	}));
	if (!go || !state || !rows.length) return;
	let current: Current | null = null;
	// While there is something to set up, its button is the main one of the page.
	const wait = (on: boolean): void => { root.toggleAttribute('data-setup-wait', on); };
	wait(true);
	const kinds = rows.map(({ what }) => KINDS[what]);
	const count = (): void => { if (current?.sure) go.disabled = !rows.some(({ tick }) => tick.checked && !tick.disabled); };

	const read = async (): Promise<void> => {
		go.disabled = true;
		state.textContent = 'Reading what you have on Nostr…';
		current = await readLatest(options.pubkey, kinds, options.readRelays());
		go.textContent = current.sure ? 'Set up my key' : 'Try again';
		state.textContent = current.sure ? '' : NOT_SURE;
		if (!current.sure) { go.disabled = false; return; }
		for (const one of rows) {
			const plan = planOf(one.what, current.events.get(KINDS[one.what]), one.row.dataset.value || '');
			one.next = plan.next;
			one.note.textContent = plan.note;
			one.tick.checked = plan.tick;
			one.tick.disabled = !plan.next;
		}
		count();
		go.hidden = rows.every(({ next }) => !next);
		wait(!go.hidden);
	};
	for (const { tick } of rows) tick.addEventListener('change', count);

	go.addEventListener('click', async () => {
		if (!current?.sure) { await read(); return; }
		const before = current;
		const ids = (all: Current): string => kinds.map(kind => all.events.get(kind)?.id || '').join();
		go.disabled = true;
		for (const { tick } of rows) tick.dataset.was = String(tick.disabled), tick.disabled = true;
		state.textContent = 'Checking…';
		const latest = await readLatest(options.pubkey, kinds, options.readRelays());
		for (const { tick } of rows) tick.disabled = tick.dataset.was == 'true';
		if (!latest.sure) { state.textContent = NOT_SURE; go.disabled = false; return; }
		if (ids(latest) != ids(before)) { await read(); state.textContent = 'Something changed on Nostr in the meantime. This is how it would be now.'; return; }
		const wanted = rows.filter(({ tick, next }) => next && tick.checked);
		for (const { tick } of rows) tick.disabled = true;
		let left = 0;
		for (const [i, one] of wanted.entries()) {
			state.textContent = wanted.length > 1 ? `Signing ${i + 1} of ${wanted.length}…` : 'Signing…';
			try {
				if (!await publishNext(options.pubkey, { kind: KINDS[one.what], ...one.next! }, latest, '')) throw new Error('No relay accepted it');
				one.note.textContent = 'Added';
				one.next = null;
			} catch (error) {
				left++;
				one.note.textContent = `Not added. ${error instanceof Error && error.message ? error.message : 'It was not signed'}`;
			}
		}
		for (const { tick, next } of rows) tick.disabled = !next;
		state.textContent = left ? 'You can try again with what is left.' : 'Done. Your apps will see it in a moment.';
		wait(left > 0);
		current = latest;
		go.hidden = !left && !rows.some(({ next }) => next);
		if (left) await readLatest(options.pubkey, kinds, options.readRelays()).then(again => { if (again.sure) current = again; });
		count();
	});
	await read();
};

export { mountSetup, planOf };
