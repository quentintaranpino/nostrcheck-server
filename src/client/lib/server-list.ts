/**
 * Your media servers (kind 10063, BUD-03) on /account/servers: the first is
 * where apps upload, the rest keep copies. Nothing is published until the
 * button is pressed.
 *
 * Markup inside `root`: [data-sl-edit] what is hidden when the list can't be
 * read, [data-sl-list] the <ol>, [data-sl-add] the form, [data-sl-ours] adds
 * this server, [data-sl-state], [data-sl-save] and [data-sl-save-state].
 */
import { el } from './dom.js';
import { hostKey, isPublicHost, serverUrls, setServers } from './nostr-lists.js';
import { signer } from './nostr.js';
import { waiting } from './skeleton.js';
import { NOT_SURE, publishNext, readLatest } from './replaceable.js';

const mountServerList = async (root: HTMLElement, options: { pubkey: string, readRelays: () => string[], nsec: () => string, needKey: () => void }): Promise<void> => {
	const $ = <T extends HTMLElement = HTMLElement>(name: string): T | null => root.querySelector<T>(`[data-sl-${name}]`);
	const list = $('list'), state = $('state'), save = $<HTMLButtonElement>('save'), saveState = $('save-state'), ours = $<HTMLButtonElement>('ours'), form = $<HTMLFormElement>('add'), edit = $('edit');
	if (!list || !state || !save || !saveState || !edit) return;

	const read = () => readLatest(options.pubkey, [10063], options.readRelays());
	// The list and its form stay hidden until it is known what there is to change.
	const box = el('div');
	state.before(box);
	const arrived = waiting(box, 'row', 3, { state, text: 'Reading your list from your relays…' });
	const current = await read();
	arrived();
	box.remove();
	if (!current.sure && !current.events.has(10063)) {
		state.textContent = 'Your relays did not answer, so your list can\'t be shown or changed now. Reload the page to try again.';
		return;
	}
	let shown = current.events.get(10063)?.id;
	// Whoever has no list starts with this server.
	const fresh = !current.events.has(10063) && !!ours?.dataset.slOurs;
	let urls = fresh ? [ours!.dataset.slOurs!] : serverUrls(current.events.get(10063));

	const render = (): void => {
		list.replaceChildren(...urls.map((url, i) => {
			const li = el('li', 'nc-sl');
			const what = el('div', 'nc-sl-what');
			what.append(el('b', '', url.replace(/^https?:\/\//, '').replace(/\/+$/, '')), el('span', '', i == 0 ? 'Main: apps upload here' : 'Backup'));
			li.append(what);
			const act = (label: string, run: () => void): void => {
				const button = el('button', 'nc-button nc-button-small', label);
				button.type = 'button';
				button.setAttribute('aria-label', `${label}: ${url}`);
				button.addEventListener('click', () => { run(); render(); });
				li.append(button);
			};
			if (i > 0) act('Make main', () => { urls = [url, ...urls.filter(other => other != url)]; });
			act('Remove', () => { urls = urls.filter(other => other != url); });
			return li;
		}));
		if (ours) ours.hidden = urls.some(url => hostKey(url) == hostKey(ours.dataset.slOurs || ''));
		state.textContent = urls.length ? (fresh && !shown ? 'You have no media servers yet. This is a good start, publish it and your apps will upload here.' : '') : 'No media servers on your list. Add one and publish it, and your apps will upload there.';
	};
	render();
	edit.hidden = false;

	const add = (url: string): void => { if (!urls.some(other => hostKey(other) == hostKey(url))) urls = [...urls, url]; render(); };
	ours?.addEventListener('click', () => add(ours.dataset.slOurs || ''));
	form?.addEventListener('submit', event => {
		event.preventDefault();
		const input = form.querySelector('input');
		const value = input?.value.trim();
		if (!input || !value) return;
		let url: URL;
		try { url = new URL(/^https?:\/\//.test(value) ? value : `https://${value}`); } catch { input.setCustomValidity('Not a server address'); input.reportValidity(); return; }
		input.setCustomValidity('');
		input.value = '';
		add(url.origin);
	});
	form?.querySelector('input')?.addEventListener('input', event => (event.target as HTMLInputElement).setCustomValidity(''));

	save.addEventListener('click', async () => {
		if (!urls.length) { saveState.textContent = 'Keep at least one server.'; return; }
		const local = urls.find(url => !isPublicHost(new URL(url).host));
		if (local) { saveState.textContent = `${local} only works on this computer or network, so it can't go on your public list.`; return; }
		const nsec = options.nsec();
		if (!signer() && !nsec) { options.needKey(); saveState.textContent = 'Publishing needs your signer: a Nostr browser extension, or your nsec in the field above.'; return; }
		save.disabled = true;
		saveState.textContent = 'Checking your current list…';
		try {
			const latest = await read();
			if (!latest.sure) throw new Error(NOT_SURE);
			const before = latest.events.get(10063);
			if (before?.id != shown) throw new Error('Your list changed in another app. Reload the page to see it before publishing.');
			saveState.textContent = 'Signing…';
			const done = await publishNext(options.pubkey, { kind: 10063, ...setServers(before, urls) }, latest, nsec);
			if (!done) throw new Error('No relay accepted the list. Nothing changed.');
			shown = done.id;
			state.textContent = '';
			saveState.textContent = 'Media servers published.';
		} catch (error) {
			saveState.textContent = error instanceof Error ? error.message : 'Could not publish the list.';
		} finally { save.disabled = false; }
	});
};

export { mountServerList };
