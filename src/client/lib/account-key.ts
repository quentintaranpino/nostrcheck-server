/**
 * The key of a new account on its account pages, while this browser keeps it:
 * it signs what they change, and they are told to save it and what comes next.
 * Markup: components/account-key.ejs and layout/account-nav.ejs, hidden for everybody else.
 */
import { busy } from './auth-form.js';
import { forgetKey, keptKey } from './kept-key.js';
import { setOwnSigner } from './nostr.js';
import { copyKey, saveKeyFile } from './save-key.js';

/** True when the key is here, and signing from now on. */
const mountAccountKey = async (root: Document, pubkey: string, name: string): Promise<boolean> => {
	const key = await keptKey(pubkey);
	if (!key) return false;
	setOwnSigner({ getPublicKey: async () => key.pubkey, signEvent: async event => key.sign(event as Parameters<typeof key.sign>[0]) });
	const parts = [...root.querySelectorAll<HTMLElement>('[data-own-key]')];
	for (const part of parts) part.hidden = false;
	// The link of the side menu points at something that was hidden when the page opened.
	if (location.hash == '#your-key') document.getElementById('your-key')?.scrollIntoView();

	const panel = root.querySelector<HTMLElement>('[data-own-key="panel"]');
	if (!panel) return true;
	const find = <T extends HTMLElement>(what: string): T | null => panel.querySelector<T>(`[data-key-${what}]`);
	const state = find('state');
	const say = (text: string): void => { if (state) state.textContent = text; };
	const secret = find('secret'), show = find<HTMLButtonElement>('show');
	const reveal = (yes: boolean): void => {
		if (!secret || !show) return;
		secret.textContent = yes ? key.nsec() : '•'.repeat(28);
		secret.toggleAttribute('data-hidden', !yes);
		if (yes) secret.removeAttribute('aria-hidden'); else secret.setAttribute('aria-hidden', 'true');
		show.textContent = yes ? 'Hide it' : 'Show it';
		show.setAttribute('aria-pressed', String(yes));
	};
	reveal(false);
	show?.addEventListener('click', () => reveal(show.getAttribute('aria-pressed') != 'true'));
	const copy = find<HTMLButtonElement>('copy');
	copy?.addEventListener('click', async () => { if (!await copyKey(copy, key)) reveal(true); });

	const toggle = find<HTMLButtonElement>('file'), form = find<HTMLFormElement>('fileform');
	const input = form?.querySelector('input'), save = form?.querySelector('button');
	toggle?.addEventListener('click', () => {
		if (!form) return;
		form.hidden = !form.hidden;
		toggle.setAttribute('aria-expanded', String(!form.hidden));
		if (!form.hidden) input?.focus();
	});
	form?.addEventListener('submit', event => {
		event.preventDefault();
		if (save?.disabled) return;
		busy(save || null, 'Preparing…', async () => {
			const problem = await saveKeyFile(key, input?.value || '', name);
			say(problem || 'File saved. Keep its password too.');
			if (!problem && input) input.value = '';
		});
	});

	// Twice, as it can't be undone from here.
	const remove = find<HTMLButtonElement>('remove');
	remove?.addEventListener('click', async () => {
		if (remove.dataset.sure === undefined) {
			remove.dataset.sure = '';
			remove.textContent = 'I saved it, remove it';
			say('Without a copy of it the account is lost.');
			return;
		}
		if (!await forgetKey(pubkey)) { say('It could not be removed. Try again.'); return; }
		setOwnSigner(null);
		key.wipe();
		for (const part of parts) part.hidden = true;
	});

	const firefox = /firefox/i.test(navigator.userAgent);
	for (const link of root.querySelectorAll<HTMLElement>('[data-key-for]')) link.hidden = (link.dataset.keyFor == 'firefox') != firefox;
	return true;
};

export { mountAccountKey };
