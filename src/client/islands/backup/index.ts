import { h, render } from 'preact';
import type { Mount } from '../index.js';
import { Backups } from './Backups.js';

/**
 * Mounts the copies of the server in the dashboard.
 * @param el - The `<div data-island="backups">` element.
 */
const mount: Mount = el => {
	render(h(Backups, {}), el);
};

export { mount };
