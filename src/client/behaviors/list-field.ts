/**
 * A list in the settings: each one with its button to remove it, and a box to add more.
 * The input the page came with keeps the whole list, separated by commas, for the form.
 */
import { el, iconButton } from '../lib/dom.js';
import { listItems } from '../lib/settings-values.js';

const attach = (root: HTMLElement): void => {
	const kept = root.querySelector<HTMLInputElement>('input[name]');
	if (!kept) return;
	const most = Number(root.dataset.most) || Infinity;
	const each = root.dataset.each ? new RegExp(`^(?:${root.dataset.each})$`) : null;
	const label = document.querySelector<HTMLLabelElement>(`label[for="${CSS.escape(kept.id)}"]`);
	const name = label?.textContent?.trim() || '';

	const list = el('ul', 'nc-list-items');
	list.setAttribute('aria-label', name);
	const row = el('div', 'nc-list-add');
	const input = el('input', 'nc-input');
	input.type = 'text';
	input.id = `add-${kept.id}`;
	input.placeholder = kept.placeholder;
	input.spellcheck = false;
	input.autocomplete = 'off';
	const said = el('p', 'nc-list-said');
	said.id = `said-${kept.id}`;
	said.setAttribute('role', 'status');
	input.setAttribute('aria-describedby', `${kept.getAttribute('aria-describedby') || ''} ${said.id}`.trim());
	const add = el('button', 'nc-button', 'Add');
	add.type = 'button';
	row.append(input, add);

	const say = (text: string): void => {
		said.textContent = text;
		input.setAttribute('aria-invalid', String(text != ''));
	};

	const set = (items: string[]): void => {
		kept.value = items.join(', ');
		for (const type of ['input', 'change']) kept.dispatchEvent(new Event(type, { bubbles: true }));
	};

	const draw = (): void => {
		const items = listItems(kept.value);
		list.replaceChildren(...items.map((item, at) => {
			const line = el('li');
			line.append(el('span', '', item));
			if (kept.disabled) return line;
			const remove = iconButton('nc-list-remove', `Remove ${item}`, 'x');
			remove.addEventListener('click', () => {
				set(listItems(kept.value).filter((_, i) => i != at));
				// The next one takes its place, so several go without moving.
				const left = list.querySelectorAll<HTMLButtonElement>('.nc-list-remove');
				(left[Math.min(at, left.length - 1)] || input).focus();
			});
			line.append(remove);
			return line;
		}));
		list.hidden = items.length == 0;
		row.hidden = kept.disabled || items.length >= most;
	};

	const take = (): void => {
		const items = listItems(kept.value);
		const typed = listItems(input.value).filter((item, at, all) => all.indexOf(item) == at);
		if (typed.length == 0) return say('');
		if (each && !typed.every(item => each.test(item))) return say(root.dataset.rule || 'This is not in the right format');
		const added = typed.filter(item => !items.includes(item));
		if (added.length == 0) return say('It is already there');
		if (items.length + added.length > most) return say(`${most} at most`);
		input.value = '';
		say('');
		set([...items, ...added]);
	};

	add.addEventListener('click', () => { take(); if (!row.hidden) input.focus(); });
	input.addEventListener('keydown', event => {
		if (event.key != 'Enter') return;
		event.preventDefault();
		take();
	});
	// Typed and left there: it would look added and not be saved.
	input.addEventListener('blur', event => { if (event.relatedTarget != add) take(); });
	input.addEventListener('input', event => { event.stopPropagation(); say(''); });
	input.addEventListener('change', event => event.stopPropagation());
	kept.addEventListener('input', draw);

	kept.hidden = true;
	if (label) label.htmlFor = input.id;
	root.append(list, row, said);
	draw();
};

const initLists = (root: ParentNode): void => {
	for (const field of root.querySelectorAll<HTMLElement>('[data-list]')) attach(field);
};

export { initLists };
