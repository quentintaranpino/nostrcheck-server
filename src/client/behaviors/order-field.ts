/**
 * What a page shows and in which order: a row for each option, with its switch, moved by its
 * handle or by its arrows. The input the page came with keeps the ones that are on, separated by commas.
 */
import { el, icon, iconButton } from '../lib/dom.js';
import { listItems } from '../lib/settings-values.js';

interface Option { value: string; label: string; help?: string; edit?: string }

const attach = (root: HTMLElement): void => {
	const kept = root.querySelector<HTMLInputElement>('input[name]');
	if (!kept) return;
	const options: Option[] = JSON.parse(root.dataset.order || '[]');
	const list = el('ul', 'nc-order-rows');
	const said = el('p', 'nc-sr');
	said.setAttribute('role', 'status');
	const rowOf = new Map<string, HTMLLIElement>();
	const onOf = new Map<string, HTMLInputElement>();

	const order = (): string[] => [...list.children].map(row => (row as HTMLElement).dataset.value || '');
	const marks = (): void => {
		const rows = [...list.children];
		rows.forEach((row, at) => {
			const [up, down] = row.querySelectorAll<HTMLButtonElement>('.nc-order-move');
			up.disabled = kept.disabled || at == 0;
			down.disabled = kept.disabled || at == rows.length - 1;
			row.toggleAttribute('data-off', !onOf.get(order()[at])?.checked);
		});
	};
	const save = (): void => {
		marks();
		const now = order().filter(value => onOf.get(value)?.checked).join(', ');
		if (now == kept.value) return;
		kept.value = now;
		for (const type of ['input', 'change']) kept.dispatchEvent(new Event(type, { bubbles: true }));
	};
	const move = (row: HTMLElement, step: -1 | 1, button: HTMLButtonElement): void => {
		if (step < 0) row.previousElementSibling?.before(row); else row.nextElementSibling?.after(row);
		save();
		said.textContent = `${row.querySelector('b')?.textContent}, ${order().indexOf(row.dataset.value || '') + 1} of ${rowOf.size}`;
		// At the end of the way that arrow is off: the other one takes the focus.
		(button.disabled ? row.querySelector<HTMLButtonElement>('.nc-order-move:not(:disabled)') : button)?.focus();
	};

	for (const option of options) {
		const row = el('li');
		row.dataset.value = option.value;
		const grip = el('span', 'nc-order-grip');
		grip.append(icon('grip'));
		const text = el('label', 'nc-order-what');
		const on = el('input', 'nc-switch');
		on.type = 'checkbox';
		on.setAttribute('role', 'switch');
		on.id = `${kept.id}-${option.value}`;
		on.disabled = kept.disabled;
		text.htmlFor = on.id;
		text.append(el('b', '', option.label));
		if (option.help) text.append(el('span', '', option.help));
		const up = iconButton('nc-order-move', `Move ${option.label} up`, 'chevron-left');
		const down = iconButton('nc-order-move', `Move ${option.label} down`, 'chevron-right');
		up.addEventListener('click', () => move(row, -1, up));
		down.addEventListener('click', () => move(row, 1, down));
		on.addEventListener('input', event => event.stopPropagation());
		on.addEventListener('change', event => { event.stopPropagation(); save(); });

		grip.addEventListener('pointerdown', event => {
			if (kept.disabled || event.button != 0) return;
			event.preventDefault();
			grip.setPointerCapture(event.pointerId);
			row.dataset.moving = '';
			const over = (at: PointerEvent): void => {
				const before = row.previousElementSibling, after = row.nextElementSibling;
				const middle = (el: Element): number => { const box = el.getBoundingClientRect(); return box.top + box.height / 2; };
				// The others move around it: taking the row itself out of the page lets go of the pointer.
				if (before && at.clientY < middle(before)) row.after(before);
				else if (after && at.clientY > middle(after)) row.before(after);
			};
			const end = (): void => {
				grip.removeEventListener('pointermove', over);
				delete row.dataset.moving;
				save();
			};
			grip.addEventListener('pointermove', over);
			grip.addEventListener('lostpointercapture', end, { once: true });
		});

		const edit = option.edit ? document.getElementById(option.edit) : null;
		const open = el('button', 'nc-linkbutton nc-order-edit', edit ? 'Edit' : '');
		open.type = 'button';
		open.hidden = !edit;
		open.setAttribute('aria-label', `Edit ${option.label}`);
		open.addEventListener('click', () => { if (edit instanceof HTMLDialogElement) edit.showModal(); });

		row.append(grip, text, open, on, up, down);
		rowOf.set(option.value, row);
		onOf.set(option.value, on);
	}

	// The ones that are on in their order, then the rest where they were.
	const draw = (): void => {
		const shown = listItems(kept.value).filter(value => rowOf.has(value));
		const now = order().filter(value => onOf.get(value)?.checked);
		if (list.children.length > 0 && now.join() == shown.join()) return;
		for (const [value, on] of onOf) on.checked = shown.includes(value);
		const rest = (list.children.length ? order() : options.map(option => option.value)).filter(value => !shown.includes(value));
		list.replaceChildren(...[...shown, ...rest].map(value => rowOf.get(value) as HTMLLIElement));
		marks();
	};
	kept.addEventListener('input', draw);
	kept.hidden = true;
	list.setAttribute('aria-label', document.querySelector(`label[for="${CSS.escape(kept.id)}"]`)?.textContent?.trim() || '');
	root.append(list, said);
	draw();
};

const initOrders = (root: ParentNode): void => {
	for (const field of root.querySelectorAll<HTMLElement>('[data-order]')) attach(field);
};

export { initOrders };
