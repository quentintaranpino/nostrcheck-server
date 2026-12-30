/** The question before something that is not undone with one click. */
import { el } from './dom.js';

/**
 * Asks, with the way out under the focus. Opens over the viewer too.
 * @param go - What the button that does it says.
 * @param danger - Whether that button is red.
 */
const confirmAction = (question: string, text: string, go: string, danger: boolean = true): Promise<boolean> => new Promise(resolve => {
	const dialog = el('dialog', 'nc-dialog nc-af-dialog');
	const head = el('div', 'nc-dialog-head');
	const title = el('h2', '', question);
	title.id = 'nc-confirm-title';
	dialog.setAttribute('aria-labelledby', title.id);
	head.append(title);
	const body = el('div', 'nc-dialog-body');
	const form = el('form', 'nc-af-dialog-actions');
	form.method = 'dialog';
	const cancel = Object.assign(el('button', 'nc-button', 'Cancel'), { type: 'submit', value: 'cancel', autofocus: true });
	form.append(cancel, Object.assign(el('button', `nc-button ${danger ? 'nc-button-danger' : 'nc-button-primary'}`, go), { type: 'submit', value: 'yes' }));
	body.append(el('p', '', text), form);
	dialog.append(head, body);
	dialog.addEventListener('close', () => { dialog.remove(); resolve(dialog.returnValue == 'yes'); }, { once: true });
	document.body.append(dialog);
	dialog.showModal();
});

export { confirmAction };
