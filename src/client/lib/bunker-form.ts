/**
 * The bunker part of the sign-in and register pages ([data-bunker]): they paste its
 * link, or its app scans our code.
 */
import { busy } from './auth-form.js';
import type { Connected } from './bunker.js';
import { bunkerKeys, forgetBunker } from './use-bunker.js';

interface BunkerPage {
	msg: HTMLElement | null;
	say: (text: string, state?: string) => void;
	/** What they came for, once the bunker said which key it signs with. What it throws is shown, to ask again. */
	use: (bunker: Connected, pubkey: string) => Promise<void>;
	/** The button of the bunker they used here before. */
	last: string;
	onLast?: () => void;
}
interface BunkerForm {
	/** The code stops waiting for an app. */
	stop: () => void;
	/** Once more with the one that is connected. False when there is none. */
	again: () => Promise<boolean>;
}

const wireBunker = (box: HTMLElement, { msg, say, use, last, onLast }: BunkerPage): BunkerForm => {
	const form = box.querySelector<HTMLFormElement>('[data-bunker-form]');
	const input = box.querySelector<HTMLInputElement>('#bunker-link');
	let held: Connected | null = null;
	// The code waits for an app until they go elsewhere.
	let waiting: AbortController | null = null;
	const stop = (): void => { waiting?.abort(); waiting = null; };

	const askApproval = (url: string): void => {
		say('Your bunker asks you to approve it. ', 'ok');
		const link = document.createElement('a');
		Object.assign(link, { href: url, target: '_blank', rel: 'noopener', textContent: 'Open its page' });
		msg?.append(link);
	};
	// Approving it late isn't a reason to connect again: the same bunker is asked once more.
	const askAgain = (bunker: Connected, text: string): void => {
		say(`${text} `);
		const button = document.createElement('button');
		Object.assign(button, { type: 'button', className: 'nc-button nc-auth-again', textContent: 'Ask again' });
		button.addEventListener('click', () => { void enter(bunker); });
		msg?.append(button);
	};
	const enter = async (bunker: Connected): Promise<void> => {
		let pubkey = '';
		say('Connected. Waiting for your bunker…', 'ok');
		try {
			pubkey = await bunker.getPublicKey();
			if (held != bunker) held?.close();
			held = bunker;
			await use(bunker, pubkey);
		} catch (error) {
			const text = error instanceof Error ? error.message : 'Your bunker did not sign the request.';
			if (pubkey) { askAgain(bunker, text); return; }
			bunker.close();
			say(text);
		}
	};

	form?.addEventListener('submit', event => {
		event.preventDefault();
		busy(form.querySelector<HTMLButtonElement>('button[type="submit"]'), 'Waiting for your bunker…', async () => {
			const typed = (input?.value || '').trim();
			say('');
			if (!typed) { say('Paste the link of your bunker. It starts with bunker://'); input?.focus(); return; }
			if (/^(nsec|ncryptsec)1/i.test(typed)) { if (input) input.value = ''; say('That is your private key. It doesn\'t go here. Paste the link of your bunker.'); return; }
			stop();
			let bunker: Connected;
			try { bunker = await (await import('./bunker.js')).connectBunker(typed, askApproval); } catch (error) { say(error instanceof Error ? error.message : 'Your bunker did not answer.'); return; }
			await enter(bunker);
		});
	});

	const show = box.querySelector<HTMLButtonElement>('[data-bunker-show]');
	const code = box.querySelector<HTMLElement>('[data-bunker-code]');
	let link = '';
	show?.addEventListener('click', () => busy(show, 'One moment…', async () => {
		stop();
		const mine = new AbortController();
		waiting = mine;
		say('');
		const { inviteBunker } = await import('./bunker.js');
		const invite = inviteBunker((box.dataset.relays || '').split(' ').filter(Boolean), box.dataset.name || location.hostname, mine.signal, askApproval);
		link = invite.link;
		box.querySelector('[data-bunker-open]')?.setAttribute('href', link);
		if (code) code.hidden = false;
		const qr = box.querySelector<HTMLElement>('[data-bunker-qr]');
		if (qr) await (await import('./qr.js')).drawQr(qr, link, 1);
		invite.connected.then(enter, () => {
			if (waiting != mine) return;
			if (code) code.hidden = true;
			say('The connection was lost. Show a new code.');
		});
	}));
	const copy = box.querySelector<HTMLButtonElement>('[data-bunker-copy]');
	copy?.addEventListener('click', async () => {
		try { await navigator.clipboard.writeText(link); copy.textContent = 'Copied'; } catch { copy.textContent = 'Not copied'; }
		window.setTimeout(() => { copy.textContent = 'Copy code'; }, 2000);
	});

	// The one they used here, when the session ended before they signed out.
	bunkerKeys().then(keys => {
		const pubkey = keys[0];
		if (!pubkey || !form) return;
		const button = document.createElement('button');
		Object.assign(button, { type: 'button', className: 'nc-button nc-button-primary nc-auth-go nc-auth-kept', textContent: last });
		button.addEventListener('click', () => busy(button, 'Waiting for your bunker…', async () => {
			const bunker = await (await import('./bunker.js')).keptBunker(pubkey);
			if (bunker) { await enter(bunker); return; }
			await forgetBunker(pubkey);
			button.remove();
			say('That bunker could not be read. Paste its link again.');
		}));
		form.before(button);
		form.querySelector('button[type="submit"]')?.classList.remove('nc-button-primary');
		onLast?.();
	});

	return { stop, again: async () => { if (!held) return false; await enter(held); return true; } };
};

export type { BunkerForm };
export { wireBunker };
