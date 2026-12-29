/** Changes to the signed-in key's own files, for every page that offers them. */
import { confirmAction } from './confirm.js';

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

/** Asks before deleting, worded for one file or many. */
const confirmDelete = (n: number): Promise<boolean> => {
	const count = `${n.toLocaleString('en')} ${n == 1 ? 'file' : 'files'}`;
	return n == 1
		? confirmAction('Delete this file?', 'It is removed from this server for good and its link stops working. Copies on other servers, or already saved by clients, are not affected.', 'Delete')
		: confirmAction(`Delete ${count}?`, 'They are removed from this server for good and their links stop working. Copies on other servers, or already saved by clients, are not affected.', `Delete ${count}`);
};

export { changeOwnFile, confirmDelete };
