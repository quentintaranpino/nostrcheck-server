/**
 * "Confirm it's you": for the settings, on its own page before they open and in a
 * dialog when the time runs out with something still to save. For the password of
 * the account, in a dialog each time.
 */
import { postJson } from './dash-api.js';
import { hasBunker, hasOwnSigner, signer } from './nostr.js';
import { useBunker } from './use-bunker.js';

const URL_CONFIRM = '/settings/confirm';

/**
 * Wires the form (components/admin/confirm.ejs).
 * @param root - The element that holds it.
 * @param done - Called once the server has said yes.
 */
const wireConfirm = (root: HTMLElement, done: () => void): void => {
	const url = root.dataset.confirmUrl || URL_CONFIRM;
	const find = <T extends HTMLElement>(name: string): T | null => root.querySelector<T>(`[data-confirm-${name}]`);
	const msg = find('msg');
	const say = (text: string, state = 'bad'): void => { if (msg) { msg.textContent = text; msg.dataset.state = state; } };

	const send = async (button: HTMLButtonElement | null, body: () => Promise<Record<string, unknown> | null>, after: () => void = done): Promise<void> => {
		if (button?.disabled) return;
		if (button) button.disabled = true;
		say('');
		try {
			const what = await body();
			if (!what) return;
			const answer = await postJson(url, what);
			if (answer.ok) after(); else say(answer.message);
		} finally { if (button) button.disabled = false; }
	};

	const other = find<HTMLDetailsElement>('other');
	const sign = find<HTMLButtonElement>('sign');
	const ready = useBunker().catch(() => false).then(() => {
		if (!signer() && other) other.open = true;
		if (sign && hasOwnSigner()) sign.textContent = hasBunker() ? 'Confirm with your bunker' : 'Confirm with the key in this browser';
	});
	sign?.addEventListener('click', () => send(sign, async () => {
		await ready;
		const nostr = signer();
		if (hasBunker()) say('Waiting for your bunker. Approve it there.', 'ok');
		if (!nostr) { say('No Nostr extension found in this browser. Use one of the other ways.'); if (other) other.open = true; return null; }
		try {
			return await nostr.signEvent({
				kind: 27235,
				created_at: Math.floor(Date.now() / 1000),
				tags: [['u', location.origin + url], ['method', 'POST']],
				content: '',
			}) as Record<string, unknown>;
		} catch (error) { say(hasBunker() && error instanceof Error ? error.message : 'The extension did not sign it.'); return null; }
	}));

	const codeForm = find<HTMLFormElement>('code');
	const code = codeForm?.querySelector<HTMLInputElement>('input') || null;
	const ask = find<HTMLButtonElement>('send');
	ask?.addEventListener('click', () => send(ask, async () => ({ send: true }), () => { say('Code sent. Check your Nostr direct messages.', 'ok'); code?.focus(); }));
	codeForm?.addEventListener('submit', event => {
		event.preventDefault();
		send(codeForm.querySelector<HTMLButtonElement>('[type="submit"]'), async () => {
			const otc = (code?.value || '').trim();
			if (otc == '') { say('Paste the code from your Nostr inbox.'); return null; }
			return { otc };
		}, () => { if (code) code.value = ''; done(); });
	});

	const passForm = find<HTMLFormElement>('pass');
	passForm?.addEventListener('submit', event => {
		event.preventDefault();
		send(passForm.querySelector<HTMLButtonElement>('[type="submit"]'), async () => {
			const input = passForm.querySelector<HTMLInputElement>('input[type="password"]');
			const password = input?.value || '';
			if (password == '') { say('Enter your password.'); return null; }
			if (input) input.value = '';
			return { password };
		});
	});
};

let asking: Promise<boolean> | null = null;

/** Opens the dialog of the page. True once confirmed, false when it is closed. */
const askConfirm = (): Promise<boolean> => {
	const dialog = document.getElementById('confirm-dialog');
	if (!(dialog instanceof HTMLDialogElement)) return Promise.resolve(false);
	if (!asking) {
		asking = new Promise<boolean>(resolve => {
			let yes = false;
			if (!dialog.dataset.wired) {
				dialog.dataset.wired = '1';
				wireConfirm(dialog, () => dialog.dispatchEvent(new Event('confirmed')));
			}
			const ok = (): void => { yes = true; dialog.close(); };
			dialog.addEventListener('confirmed', ok, { once: true });
			dialog.addEventListener('close', () => { dialog.removeEventListener('confirmed', ok); resolve(yes); }, { once: true });
			dialog.showModal();
		}).finally(() => { asking = null; });
	}
	return asking;
};

/** fetch for what needs it, the settings and the password: asks to confirm when the server wants it, then sends it again. */
const settingsFetch: typeof fetch = async (url, init) => {
	const response = await fetch(url, init);
	if (response.status != 403) return response;
	const data = await response.clone().json().catch(() => null) as { confirm?: boolean } | null;
	return data?.confirm === true && await askConfirm() ? fetch(url, init) : response;
};

export { settingsFetch, wireConfirm };
