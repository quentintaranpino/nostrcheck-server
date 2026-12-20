import { render } from 'preact';
import type { Mount } from '../index.js';
import { ChangesBar } from './ChangesBar.js';

/**
 * Mounts the changes bar of a settings page.
 * @param el - The `<div data-island="settings">` element.
 * @param props - `domain`: the tenant being edited, or null for the global settings.
 */
const mount: Mount = (el, props) => {
	const domain = typeof props.domain == 'string' && props.domain != '' ? props.domain : null;
	render(<ChangesBar domain={domain} />, el);
};

export { mount };
