/**
 * The Appearance section: the page shows how the site would look while it is
 * edited, and picking a theme fills the rest of the fields, as changes to
 * review like any other. Every value goes through the fields, so what is
 * undone in the changes bar is undone here too.
 */
import { appearanceFields, appearancePresets, presetLook, presetOf } from '../../lib/frontend/appearance-fields.js';
import { readLook } from '../../lib/frontend/theme.js';
import { createAppearancePreview, dressSample } from '../lib/appearance-preview.js';
import { el } from '../lib/dom.js';
import { createLookSample } from '../lib/look-sample.js';
import { fillFields, find, pendingChanges, valueOf } from '../lib/settings-form.js';
import { shownSection } from '../lib/settings-nav.js';

const THEME = 'appearance.theme';
const LOOK = appearanceFields.filter(field => field.type != 'file' && field.type != 'text').map(field => field.key);

const values = (): { [key: string]: unknown } => Object.fromEntries(LOOK.map(key => {
	const field = appearanceFields.find(item => item.key == key);
	return [key.replace(/^appearance\./, ''), field?.type == 'switch' ? valueOf(key) == 'true' : valueOf(key)];
}));

// What a theme leaves in each field. A color that is the one of an empty field stays
// empty, unless empty would mean another one: that of the global settings.
const fillsOf = (name: string): { [key: string]: string } => {
	const preset = appearancePresets.find(item => item.name == name);
	const fills: { [key: string]: string } = {};
	for (const [short, value] of Object.entries(preset?.fills || {})) {
		const key = `appearance.${short}`;
		const own = appearanceFields.find(field => field.key == key)?.placeholder;
		const inherited = find(key)?.row.dataset.global || '';
		fills[key] = own != undefined && own == value && inherited == '' ? '' : String(value);
	}
	return fills;
};

// A small page in the look of the theme.
const drawThemes = (cards: HTMLElement[]): void => {
	const current = document.documentElement.dataset.theme == 'light' ? 'light' : 'dark';
	for (const card of cards) {
		const preset = appearancePresets.find(item => item.name == card.dataset.art);
		if (!preset) continue;
		const look = presetLook(preset);
		if (card.children.length == 0) {
			const lines = [el('b', '', 'Aa'), el('i'), el('i'), el('em')];
			for (const name of ['media', 'relay', 'identity']) lines.push(el('u', `nc-art-${name}`));
			card.append(...lines);
		}
		dressSample(card, look, look.colorMode == 'system' ? current : look.colorMode);
	}
};

/**
 * Wires the section.
 * @param root - The settings page.
 */
const initAppearance = (root: HTMLElement): void => {
	const row = find(THEME)?.row;
	if (!row) return;
	const preview = createAppearancePreview();

	const section = row.closest<HTMLElement>('[data-section]');
	const sample = createLookSample();
	section?.querySelector('.nc-set-head')?.after(sample.node);
	section?.setAttribute('data-wired', '');
	const pictureOf = (key: string): string => find(key)?.row.querySelector('img')?.src || '';
	const logos = (): { light: string, dark: string } => ({ light: pictureOf('appearance.server.logo.light'), dark: pictureOf('appearance.server.logo.dark') });

	const cards = [...row.querySelectorAll<HTMLElement>('.nc-choice-art')];
	drawThemes(cards);
	new MutationObserver(() => drawThemes(cards)).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

	// Something was changed after picking the theme: say so, and how to go back to it.
	const changed = el('p', 'nc-set-changed');
	const again = el('button', 'nc-linkbutton');
	again.type = 'button';
	again.addEventListener('click', () => fillFields(fillsOf(valueOf(THEME))));
	changed.append(el('span', '', 'With your own changes.'), again);
	row.querySelector('.nc-choice')?.after(changed);

	let asked = 0;
	const paint = (): void => {
		asked = 0;
		const now = values();
		const theme = appearancePresets.find(item => item.name == valueOf(THEME));
		changed.hidden = !theme || row.dataset.locked != undefined || presetOf(now) == theme.name;
		sample.paint({ look: readLook(now), name: valueOf('appearance.siteName').trim() || location.hostname, logos: logos() });
		again.textContent = `Back to ${theme?.label || ''}`;
		// Only while something is edited, and only here: the rest of the page keeps its look.
		const edited = shownSection() == 'appearance' && pendingChanges().some(change => LOOK.includes(change.name));
		if (edited) preview.apply(now);
		else preview.clear();
	};
	// Once per frame at most: dragging in the color picker asks for many.
	const ask = (): void => { if (asked == 0) asked = requestAnimationFrame(paint); };

	root.addEventListener('input', ask);
	root.addEventListener('change', e => {
		// Picked by hand. The changes bar puts values back too, and that must not fill anything.
		if (e.isTrusted && e.target instanceof HTMLInputElement && e.target.name == THEME) fillFields(fillsOf(e.target.value));
		ask();
	});
	document.addEventListener('settings-section', paint);
	paint();
};

export { initAppearance };
