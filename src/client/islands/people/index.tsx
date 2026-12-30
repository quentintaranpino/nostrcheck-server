import { render } from 'preact';
import type { Mount } from '../index.js';
import type { DecidedCard, DoubtCard } from '../../../lib/frontend/doubts.js';
import { People } from './People.js';

/**
 * Mounts the addresses to check of the dashboard.
 * @param el - The `<div data-island="people">` element.
 * @param props - `cards` and `decided` (lib/frontend/doubts.ts).
 */
const mount: Mount = (el, props) => {
	render(<People first={(props.cards as DoubtCard[]) || []} before={(props.decided as DecidedCard[]) || []} />, el);
};

export { mount };
