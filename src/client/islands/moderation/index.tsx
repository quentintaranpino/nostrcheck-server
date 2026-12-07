import { render } from 'preact';
import type { Mount } from '../index.js';
import type { Category } from '../dashboard/AskDialog.js';
import { Queue } from './Queue.js';

/**
 * Mounts the moderation queue of the dashboard.
 * @param el - The `<div data-island="moderation">` element.
 * @param props - `categories`: the closed set a ban is filed under (lib/frontend/dashboard.ts).
 */
const mount: Mount = (el, props) => {
	render(<Queue categories={(props.categories as Category[]) || []} />, el);
};

export { mount };
