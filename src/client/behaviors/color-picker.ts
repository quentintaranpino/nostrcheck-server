/**
 * The colour picker: a text field with the hex value, which is the one that
 * counts, and a button that opens a square for saturation and brightness, a
 * slider for the hue and a few colours to start from. Whatever is picked goes
 * to the field with the usual input and change events.
 */
import { el } from '../lib/dom.js';
import { fullHex, hexToHsv, hsvToHex } from '../lib/color.js';
import type { Hsv } from '../lib/color.js';

const SWATCHES = ['#a575ff', '#5b8def', '#0ea5b7', '#30a46c', '#e2a336', '#f76b15', '#e5484d', '#ff66b2'];

const limit = (value: number): number => Math.min(1, Math.max(0, value));
const percent = (value: number): string => `${Math.round(value * 100)}%`;

const attach = (root: HTMLElement): void => {
	const field = root.querySelector<HTMLInputElement>('input');
	const button = root.querySelector<HTMLButtonElement>('[data-color-open]');
	if (!field || !button) return;
	const name = (button.getAttribute('aria-label') || '').replace(/^Pick the /, '');

	// Kept apart from the field: a grey has no hue, and the slider must not jump because of it.
	let color: Hsv = { h: 0, s: 0, v: 0 };
	let panel: HTMLElement | null = null;
	let ours = false;

	const square = el('div', 'nc-color-square');
	const knob = el('span', 'nc-color-knob');
	const hue = el('input', 'nc-color-hue');
	const swatches = el('div', 'nc-color-swatches');
	const reset = el('button', 'nc-linkbutton', 'Use the default');

	const paint = (): void => {
		const value = fullHex(field.value);
		root.style.setProperty('--picked', value || fullHex(field.placeholder) || 'transparent');
		root.toggleAttribute('data-empty', field.value.trim() == '');
		square.style.setProperty('--pure', hsvToHex({ h: color.h, s: 1, v: 1 }));
		knob.style.left = percent(color.s);
		knob.style.top = percent(1 - color.v);
		square.setAttribute('aria-valuenow', String(Math.round(color.s * 100)));
		square.setAttribute('aria-valuetext', `Saturation ${percent(color.s)}, brightness ${percent(color.v)}`);
		hue.value = String(Math.round(color.h));
		hue.setAttribute('aria-valuetext', `${Math.round(color.h)} degrees`);
		for (const swatch of swatches.children) swatch.setAttribute('aria-pressed', String((swatch as HTMLElement).dataset.color == value));
		reset.hidden = field.value == '';
	};

	const follow = (): void => {
		const value = fullHex(field.value) || fullHex(field.placeholder);
		if (value) {
			const next = hexToHsv(value);
			color = next.s == 0 || next.v == 0 ? { ...next, h: color.h } : next;
		}
		paint();
	};

	const send = (type: 'input' | 'change'): void => {
		ours = true;
		field.dispatchEvent(new Event(type, { bubbles: true }));
		ours = false;
	};
	const pick = (next: Hsv, done: boolean): void => {
		color = next;
		field.value = hsvToHex(color);
		paint();
		send('input');
		if (done) send('change');
	};

	const build = (): HTMLElement => {
		const box = el('div', 'nc-color-panel');
		box.setAttribute('role', 'dialog');
		box.setAttribute('aria-label', `Pick the ${name}`);

		square.tabIndex = 0;
		square.setAttribute('role', 'slider');
		square.setAttribute('aria-label', 'Saturation and brightness');
		square.setAttribute('aria-valuemin', '0');
		square.setAttribute('aria-valuemax', '100');
		square.append(knob);
		const point = (e: PointerEvent, done: boolean): void => {
			const area = square.getBoundingClientRect();
			pick({ ...color, s: limit((e.clientX - area.left) / area.width), v: limit(1 - (e.clientY - area.top) / area.height) }, done);
		};
		square.addEventListener('pointerdown', e => { square.setPointerCapture(e.pointerId); point(e, false); });
		square.addEventListener('pointermove', e => { if (square.hasPointerCapture(e.pointerId)) point(e, false); });
		square.addEventListener('pointerup', e => point(e, true));
		square.addEventListener('keydown', e => {
			const step = e.shiftKey ? 0.1 : 0.01;
			const move: { [key: string]: [number, number] } = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
			if (!move[e.key]) return;
			e.preventDefault();
			pick({ ...color, s: limit(color.s + move[e.key][0]), v: limit(color.v + move[e.key][1]) }, true);
		});

		hue.type = 'range';
		hue.min = '0';
		hue.max = '359';
		hue.setAttribute('aria-label', 'Hue');
		// Their own events would reach the form as if they came from a setting.
		for (const type of ['input', 'change'] as const) hue.addEventListener(type, e => {
			e.stopPropagation();
			pick({ ...color, h: Number(hue.value) }, type == 'change');
		});

		for (const hex of (root.dataset.swatches || '').split(' ').map(fullHex).filter(Boolean).concat(root.dataset.swatches ? [] : SWATCHES)) {
			const swatch = el('button', 'nc-color-swatch');
			swatch.type = 'button';
			swatch.dataset.color = hex;
			swatch.style.setProperty('--swatch', hex);
			swatch.setAttribute('aria-label', hex);
			swatch.addEventListener('click', () => pick(hexToHsv(hex), true));
			swatches.append(swatch);
		}

		reset.type = 'button';
		reset.addEventListener('click', () => {
			field.value = '';
			send('input');
			send('change');
			follow();
			close(true);
		});

		box.append(square, hue, swatches, reset);
		box.hidden = true;
		root.append(box);
		return box;
	};

	const onAway = (e: Event): void => { if (e.target instanceof Node && !root.contains(e.target)) close(false); };
	const onKey = (e: KeyboardEvent): void => {
		if (e.key != 'Escape' || !panel || panel.hidden) return;
		e.preventDefault();
		e.stopPropagation();
		close(true);
	};

	const close = (back: boolean): void => {
		if (!panel || panel.hidden) return;
		panel.hidden = true;
		button.setAttribute('aria-expanded', 'false');
		document.removeEventListener('pointerdown', onAway);
		document.removeEventListener('focusin', onAway);
		if (back) button.focus();
	};
	const open = (): void => {
		panel = panel || build();
		follow();
		panel.hidden = false;
		button.setAttribute('aria-expanded', 'true');
		// Over the field when it doesn't fit under it.
		panel.toggleAttribute('data-above', root.getBoundingClientRect().bottom + panel.offsetHeight + 90 > window.innerHeight && root.getBoundingClientRect().top > panel.offsetHeight + 80);
		document.addEventListener('pointerdown', onAway);
		document.addEventListener('focusin', onAway);
		square.focus({ preventScroll: true });
	};

	button.addEventListener('click', () => { if (panel && !panel.hidden) close(true); else open(); });
	root.addEventListener('keydown', onKey);
	// Typed in the field, or put back by the changes bar.
	field.addEventListener('input', () => { if (!ours) follow(); });
	button.disabled = field.disabled;
	follow();
};

/**
 * Wires every colour field of an element.
 * @param root - Where to look for `[data-color]`.
 */
const initColorPickers = (root: ParentNode): void => {
	for (const field of root.querySelectorAll<HTMLElement>('[data-color]')) attach(field);
};

export { initColorPickers };
