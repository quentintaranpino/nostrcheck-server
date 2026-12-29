/**
 * The password of the site (account-addresses.ejs): set it, change it or remove
 * it, with POST /api/v2/account/password. The server asks to confirm it's you
 * before it saves (lib/settings-confirm.ts).
 */
import { passwordProblem } from '../../lib/password.js';
import { confirmAction } from './confirm.js';
import { postJson } from './dash-api.js';
import { initReveal } from './reveal.js';
import { settingsFetch } from './settings-confirm.js';

const URL_PASSWORD = '/api/v2/account/password';

/**
 * Wires the section.
 * @param section - The element that holds it, with the shortest length in `data-min`.
 */
const mountPassword = (section: HTMLElement): void => {
	const form = section.querySelector<HTMLFormElement>('form');
	const input = section.querySelector<HTMLInputElement>('[data-pass-new]');
	const save = section.querySelector<HTMLButtonElement>('[data-pass-save]');
	const remove = section.querySelector<HTMLButtonElement>('[data-pass-remove]');
	const now = section.querySelector<HTMLElement>('[data-pass-now]');
	const label = section.querySelector<HTMLElement>('[data-pass-label]');
	const state = section.querySelector<HTMLElement>('[data-pass-state]');
	const reveal = section.querySelector<HTMLButtonElement>('[data-reveal]');
	if (!form || !input || !save || !remove) return;
	const say = (text: string, kind = ''): void => { if (state) { state.textContent = text; if (kind) state.dataset.state = kind; else delete state.dataset.state; } };
	initReveal(section);

	const others = section.querySelector<HTMLButtonElement>('[data-signout-others]');
	const told = section.querySelector<HTMLElement>('[data-signout-state]');
	others?.addEventListener('click', async () => {
		others.disabled = true;
		const answer = await postJson('/api/v2/account/signout', {});
		others.disabled = false;
		if (told) { told.textContent = `${answer.ok ? 'Done. Only this browser is signed in' : answer.message}.`; told.dataset.state = answer.ok ? 'ok' : 'bad'; }
	});

	const show = (has: boolean): void => {
		if (now) now.textContent = has ? 'You have a password.' : 'You have no password.';
		if (label) label.textContent = has ? 'New password' : 'Password';
		save.textContent = has ? 'Change password' : 'Set password';
		remove.hidden = !has;
		// One of the ways to confirm it's you, from now on or not any more.
		const confirm = document.querySelector<HTMLElement>('#confirm-dialog [data-confirm-pass]');
		if (confirm) confirm.hidden = !has;
	};

	const send = async (body: Record<string, unknown>, doing: string): Promise<boolean> => {
		save.disabled = remove.disabled = true;
		say(doing);
		const answer = await postJson(URL_PASSWORD, body, settingsFetch);
		save.disabled = remove.disabled = false;
		if (!answer.ok) say(`${answer.message}.`, 'bad');
		return answer.ok;
	};

	form.addEventListener('submit', async event => {
		event.preventDefault();
		if (save.disabled) return;
		const problem = passwordProblem(input.value, Number(section.dataset.min) || 0);
		if (problem != '') { input.setAttribute('aria-invalid', 'true'); say(`${problem}.`, 'bad'); input.focus(); return; }
		if (!await send({ password: input.value }, 'Saving…')) return;
		input.value = '';
		if (input.type == 'text') reveal?.click();
		show(true);
		say('Password saved. Your other browsers are signed out.', 'ok');
	});
	input.addEventListener('input', () => { if (input.hasAttribute('aria-invalid')) { input.removeAttribute('aria-invalid'); say(''); } });

	remove.addEventListener('click', async () => {
		if (!await confirmAction('Remove the password?', 'You will sign in with your key or a one-time code, and your other browsers are signed out.', 'Remove password')) return;
		if (!await send({ remove: true }, 'Removing…')) return;
		show(false);
		say('Password removed, and your other browsers are signed out. Sign in with your key or a one-time code.', 'ok');
		// Its button is gone: the focus stays in the section.
		input.focus();
	});
};

export { mountPassword };
