/**
 * The sample over the appearance settings: a piece of the site in light and in
 * dark, side by side, in the look that is being edited. It stays in sight while
 * the settings scroll under it.
 *
 *   const sample = createLookSample();
 *   header.after(sample.node);
 *   sample.paint({ look, name: 'My site', logos: { light: url, dark: url } });
 */
import { dressSample } from './appearance-preview.js';
import { el } from './dom.js';
import type { Look, ThemeName } from '../../lib/frontend/theme.js';

interface LookSample {
	node: HTMLElement;
	paint: (site: { look: Look, name: string, logos: { [key in ThemeName]: string } }) => void;
}

const MODES: { theme: ThemeName, label: string }[] = [{ theme: 'light', label: 'Light' }, { theme: 'dark', label: 'Dark' }];
const SECTIONS = [['media', 'Gallery'], ['relay', 'Relay'], ['identity', 'Directory'], ['pay', 'Payments']];

const createLookSample = (): LookSample => {
	// A drawing for the eyes: each setting already says its value.
	const node = el('div', 'nc-look');
	node.setAttribute('aria-hidden', 'true');

	const sides = MODES.map(({ theme, label }) => {
		const side = el('div', 'nc-look-side');
		const logo = el('img', 'nc-look-logo');
		logo.alt = '';
		logo.addEventListener('error', () => { logo.hidden = true; });
		logo.addEventListener('load', () => { logo.hidden = false; });
		const title = el('b', 'nc-look-title');
		const sections = el('p', 'nc-look-sections');
		for (const [name, text] of SECTIONS) sections.append(el('span', `nc-look-${name}`, text));
		const top = el('p', 'nc-look-top');
		top.append(logo, el('small', '', label));
		const row = el('p', 'nc-look-row');
		row.append(title, el('span', 'nc-look-button', 'Register'));
		side.append(top, row, sections);
		side.dataset.mode = theme;
		node.append(side);
		return { theme, side, logo, title };
	});

	return {
		node,
		paint: ({ look, name, logos }) => {
			for (const { theme, side, logo, title } of sides) {
				dressSample(side, look, theme);
				title.textContent = name;
				if (logo.src != logos[theme]) logo.src = logos[theme];
			}
		},
	};
};

export { createLookSample };
