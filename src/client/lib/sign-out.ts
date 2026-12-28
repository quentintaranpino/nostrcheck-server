/** Signing out with the key of the account still in this browser: it goes too, so they are asked to save it first. */
import { el } from './dom.js';
import { forgetKey, keptKey } from './kept-key.js';
import { copyKey } from './save-key.js';

/** True to go on and sign out. */
const askBeforeSignOut = async (pubkey: string): Promise<boolean> => {
	const key = pubkey ? await keptKey(pubkey) : null;
	if (!key) return true;
	return new Promise(resolve => {
		const dialog = el('dialog', 'nc-dialog nc-leave');
		dialog.setAttribute('aria-labelledby', 'signout-title');
		const head = el('div', 'nc-dialog-head');
		const title = el('h2', '', 'Is your key saved?');
		title.id = 'signout-title';
		head.append(title);
		const body = el('div', 'nc-dialog-body');
		body.append(el('p', '', 'Signing out removes your private key from this browser. It is your account, and nobody can give you another. Save a copy before you go.'));
		const copy = el('button', 'nc-button nc-button-small nc-button-primary', 'Copy the key');
		const leave = el('button', 'nc-button nc-button-small', 'It is saved, sign out');
		const stay = el('button', 'nc-button nc-button-small', 'Stay');
		for (const button of [copy, leave, stay]) button.type = 'button';
		const actions = el('div', 'nc-leave-actions');
		actions.append(stay, leave, copy);
		body.append(actions);
		dialog.append(head, body);
		let go = false;
		copy.addEventListener('click', () => copyKey(copy, key));
		stay.addEventListener('click', () => dialog.close());
		leave.addEventListener('click', async () => { go = await forgetKey(pubkey); if (go) dialog.close(); else leave.textContent = 'Not removed, try again'; });
		dialog.addEventListener('close', () => { key.wipe(); dialog.remove(); resolve(go); });
		document.body.append(dialog);
		dialog.showModal();
		copy.focus();
	});
};

export { askBeforeSignOut };
