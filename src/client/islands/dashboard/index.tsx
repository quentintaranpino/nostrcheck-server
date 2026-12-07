import { render } from 'preact';
import type { Mount } from '../index.js';
import type { DashTable } from '../../../lib/frontend/dashboard.js';
import type { Category } from './AskDialog.js';
import { DataTable } from './DataTable.js';
import { Overview } from './Overview.js';

/**
 * Mounts a page of the dashboard.
 * @param el - The `<div data-island="dashboard">` element.
 * @param props - `table`: the definition of the table to draw (lib/frontend/dashboard.ts); without it, the overview. `categories`: the ban categories. `modules` and `version` for the overview.
 */
const mount: Mount = (el, props) => {
	const table = props.table as DashTable | undefined;
	if (table) {
		render(<DataTable table={table} categories={(props.categories as Category[]) || []} />, el);
		return;
	}
	render(<Overview modules={(props.modules as string[]) || []} version={typeof props.version == 'string' ? props.version : ''} relayMemoryDays={Number(props.relayMemoryDays) || 0} />, el);
};

export { mount };
