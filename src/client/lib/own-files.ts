/** Changes to the signed-in key's own files, for every page that offers them. */
import { el } from './dom.js';

type FileAction = 'hide' | 'show' | 'delete' | 'tag' | 'untag';

/**
 * Changes one file on the server.
 * @returns What went wrong, empty when it was done, and the tags the server kept.
 */
const changeOwnFile = async (sha256: string, action: FileAction, tags?: string[]): Promise<{ problem: string; tags: string[] }> => {
	try {
		const response = await fetch('/api/v2/account/files', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ids: [sha256], tags }) });
		const data = await response.json().catch(() => ({}));
		if (Array.isArray(data.done) && data.done.includes(sha256)) return { problem: '', tags: data.tags || [] };
		return { problem: data.failed?.[0]?.message || data.message || `the server answered ${response.status}`, tags: [] };
	} catch { return { problem: 'the server did not answer', tags: [] }; }
};

/** Asks before deleting, worded for one file or many. Opens over the viewer too. */
const confirmDelete = (n: number): Promise<boolean> => new Promise(resolve => {
	const count = `${n.toLocaleString('en')} ${n == 1 ? 'file' : 'files'}`;
	const dialog = el('dialog', 'nc-dialog nc-af-dialog');
	const head = el('div', 'nc-dialog-head');
	const title = el('h2', '', n == 1 ? 'Delete this file?' : `Delete ${count}?`);
	title.id = 'nc-delete-title';
	dialog.setAttribute('aria-labelledby', title.id);
	head.append(title);
	const body = el('div', 'nc-dialog-body');
	const form = el('form', 'nc-af-dialog-actions');
	form.method = 'dialog';
	const cancel = Object.assign(el('button', 'nc-button', 'Cancel'), { type: 'submit', value: 'cancel', autofocus: true });
	const go = Object.assign(el('button', 'nc-button nc-button-danger', n == 1 ? 'Delete' : `Delete ${count}`), { type: 'submit', value: 'delete' });
	form.append(cancel, go);
	body.append(el('p', '', n == 1
		? 'It is removed from this server for good and its link stops working. Copies on other servers, or already saved by clients, are not affected.'
		: 'They are removed from this server for good and their links stop working. Copies on other servers, or already saved by clients, are not affected.'), form);
	dialog.append(head, body);
	dialog.addEventListener('close', () => { dialog.remove(); resolve(dialog.returnValue == 'delete'); }, { once: true });
	document.body.append(dialog);
	dialog.showModal();
});

export { changeOwnFile, confirmDelete };
