import { render } from 'preact';
import type { Mount } from '../index.js';
import { Workbench } from './Workbench.js';

/**
 * Mounts the tools into its island element.
 * @param el - The `<div data-island="tools">` element.
 */
const mount: Mount = (el, props) => {
	render(<Workbench relay={String(props.relay || '')} register={props.register == true} keys={props.keys == true} />, el);
};

export { mount };
