/**
 * The box over the side bar that finds a setting by its name, its help or its
 * key. All of them are in the page, so nothing is asked to the server.
 */
import { el } from '../lib/dom.js';
import { find, hiddenBy, labelOf } from '../lib/settings-form.js';
import { openSetting } from '../lib/settings-nav.js';

const MOST = 20;

interface Entry { name: string; label: string; place: string; text: string }

const entries = (): Entry[] => {
	return [...document.querySelectorAll<HTMLElement>('[data-settings-form] [data-field]')].map(row => {
		const name = row.dataset.field || '';
		const field = find(name);
		const label = field ? labelOf(field) : name;
		const section = row.closest<HTMLElement>('[data-section]')?.dataset.title || '';
		const group = row.closest('.nc-set-cluster')?.querySelector('.nc-set-group, .nc-plg-dialog h2, .nc-set-dialog h2')?.textContent || '';
		const place = [section, group].filter(Boolean).join(', ');
		const words = [...row.querySelectorAll('.nc-set-desc, .nc-bubble')].map(item => item.textContent).join(' ');
		return { name, label, place, text: `${label} ${place} ${name} ${words}`.toLowerCase() };
	});
};

/**
 * Wires the box. It stays hidden without JavaScript.
 */
const initFinder = (): void => {
	const root = document.querySelector<HTMLElement>('[data-finder]');
	const box = root?.querySelector<HTMLInputElement>('input');
	const list = root?.querySelector<HTMLElement>('[data-finder-list]');
	const count = root?.querySelector<HTMLElement>('[data-finder-count]');
	const nav = document.querySelector<HTMLElement>('[data-adm-sections]');
	if (!root || !box || !list || !count || !nav) return;
	root.hidden = false;

	const search = (): void => {
		const asked = box.value.trim().toLowerCase();
		nav.hidden = asked != '';
		if (asked == '') { list.replaceChildren(); count.textContent = ''; return; }

		const words = asked.split(/\s+/);
		// The name first, then where else it is said.
		const rank = (entry: Entry): number => {
			const label = entry.label.toLowerCase();
			return label.startsWith(asked) ? 0 : words.every(word => label.includes(word)) ? 1 : 2;
		};
		const found = entries().filter(entry => words.every(word => entry.text.includes(word))).sort((a, b) => rank(a) - rank(b));
		count.textContent = found.length == 0 ? 'No setting with those words' : `${found.length} ${found.length == 1 ? 'setting' : 'settings'}${found.length > MOST ? `, the first ${MOST}` : ''}`;
		list.replaceChildren(...found.slice(0, MOST).map(entry => {
			const button = el('button', '');
			button.type = 'button';
			const field = find(entry.name);
			const controller = field ? hiddenBy(field.row) : '';
			const needs = controller != '' ? find(controller) : null;
			button.append(el('span', 'nc-adm-found-name', entry.label), el('span', 'nc-adm-found-place', needs ? `${entry.place}. Depends on: ${labelOf(needs)}` : entry.place));
			button.addEventListener('click', () => {
				box.value = '';
				search();
				openSetting(entry.name);
			});
			const item = el('li');
			item.append(button);
			return item;
		}));
	};

	box.addEventListener('input', search);
	root.addEventListener('keydown', e => {
		const buttons = [...list.querySelectorAll<HTMLButtonElement>('button')];
		const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
		if (e.key == 'Escape' && box.value != '') {
			e.preventDefault();
			box.value = '';
			search();
			box.focus();
		} else if (e.key == 'Enter' && e.target == box) {
			e.preventDefault();
			buttons[0]?.click();
		} else if (e.key == 'ArrowDown' && at < buttons.length - 1) {
			e.preventDefault();
			buttons[at + 1].focus();
		} else if (e.key == 'ArrowUp' && at >= 0) {
			e.preventDefault();
			(at == 0 ? box : buttons[at - 1]).focus();
		}
	});
};

export { initFinder };
