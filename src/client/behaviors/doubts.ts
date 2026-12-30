/** /dashboard/doubts: "fine" marks the users as checked, and they don't come back. */
import { postJson } from '../lib/dash-api.js';
import { confirmAction } from '../lib/confirm.js';
import { toast } from '../lib/toast.js';

const BATCH = 500;

const initDoubts = (): void => {
	const root = document.querySelector<HTMLElement>('[data-doubts]');
	root?.addEventListener('click', async e => {
		const button = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-fine]');
		const row = button?.closest<HTMLElement>('[data-ids]');
		if (!button || !row) return;
		const ids = (row.dataset.ids || '').split(',').map(Number);
		if (ids.length > 1 && !await confirmAction(`Are all ${ids.length} fine?`, 'They are marked as checked and leave this list for good.', 'They are fine', false)) return;
		button.disabled = true;
		for (let from = 0; from < ids.length; from += BATCH) {
			const answer = await postJson('/api/v2/admin/bulkmoderate', { table: 'registeredData', ids: ids.slice(from, from + BATCH), field: 'checked', value: 1 });
			if (answer.ok) continue;
			toast(answer.message);
			button.disabled = false;
			return;
		}
		const section = row.closest('section');
		row.remove();
		if (section && !section.querySelector('[data-ids]')) section.remove();
		if (!root.querySelector('[data-ids]')) root.querySelector('.nc-doubts-none')?.removeAttribute('hidden');
		toast(ids.length == 1 ? 'Marked as checked' : `${ids.length} marked as checked`);
	});
};

export { initDoubts };
