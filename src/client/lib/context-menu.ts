/**
 * The menu of the right button (or the menu key) over a file or a row.
 *
 *   tile.addEventListener('contextmenu', event => openContextMenu(event, 'Actions on this file', [
 *       { label: 'Open', run: open },
 *       { label: 'Delete', danger: true, run: remove },
 *   ]));
 *
 * With Shift the browser's own menu opens, as over a text field or a selected text.
 */
import { el } from './dom.js';

interface MenuItem {
	label: string;
	danger?: boolean;
	// Why it can't be used now, "" when it can.
	why?: string;
	run: () => void;
}

const GAP = 8;
let close: ((back: boolean) => void) | null = null;

/**
 * Opens the menu where the button was pressed.
 * @param event - The contextmenu event; it is left to the browser when the menu isn't ours to open.
 * @param label - What the menu acts on, for a screen reader.
 * @param items - What it offers.
 * @returns Whether it was opened.
 */
const openContextMenu = (event: MouseEvent, label: string, items: MenuItem[]): boolean => {
	const target = event.target instanceof Element ? event.target : null;
	if (event.defaultPrevented || event.shiftKey || items.length == 0) return false;
	if (target?.closest('input:not([type="checkbox"]), textarea, select') || !(getSelection()?.isCollapsed ?? true)) return false;
	event.preventDefault();
	close?.(false);

	const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	const menu = el('div', 'nc-menu');
	menu.setAttribute('role', 'menu');
	menu.setAttribute('aria-label', label);
	menu.setAttribute('popover', 'manual');
	menu.tabIndex = -1;

	const shut = (back: boolean): void => {
		if (close != shut) return;
		close = null;
		menu.remove();
		document.removeEventListener('pointerdown', away, true);
		window.removeEventListener('scroll', leave, true);
		window.removeEventListener('resize', leave);
		window.removeEventListener('blur', leave);
		if (back && opener?.isConnected) opener.focus({ preventScroll: true });
	};
	const away = (e: Event): void => { if (!(e.target instanceof Node) || !menu.contains(e.target)) shut(false); };
	const leave = (e: Event): void => { if (!(e.target instanceof Node) || !menu.contains(e.target)) shut(false); };

	const buttons = items.map(item => {
		const button = el('button', '', item.label);
		button.type = 'button';
		button.tabIndex = -1;
		button.setAttribute('role', 'menuitem');
		if (item.danger) button.dataset.tone = 'danger';
		if (item.why) {
			button.setAttribute('aria-disabled', 'true');
			button.title = item.why;
		}
		button.addEventListener('pointerenter', () => button.focus({ preventScroll: true }));
		button.addEventListener('click', () => {
			if (item.why) return;
			shut(true);
			item.run();
		});
		return button;
	});
	menu.append(...buttons);
	menu.addEventListener('contextmenu', e => e.preventDefault());
	menu.addEventListener('keydown', e => {
		const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
		const to: { [key: string]: number } = { ArrowDown: (at + 1) % buttons.length, ArrowUp: at <= 0 ? buttons.length - 1 : at - 1, Home: 0, End: buttons.length - 1 };
		if (e.key == 'Escape' || e.key == 'Tab') { e.preventDefault(); e.stopPropagation(); shut(true); }
		else if (to[e.key] != undefined) { e.preventDefault(); buttons[to[e.key]].focus(); }
	});

	document.body.append(menu);
	if (typeof menu.showPopover == 'function') menu.showPopover();
	// The menu key has no pointer: under what has the focus.
	const box = event.clientX == 0 && event.clientY == 0 ? target?.getBoundingClientRect() : null;
	const x = box ? box.left : event.clientX;
	const y = box ? box.bottom : event.clientY;
	menu.style.left = `${Math.max(GAP, Math.min(x, window.innerWidth - menu.offsetWidth - GAP))}px`;
	menu.style.top = `${Math.max(GAP, y + menu.offsetHeight + GAP > window.innerHeight ? y - menu.offsetHeight : y)}px`;

	close = shut;
	document.addEventListener('pointerdown', away, true);
	window.addEventListener('scroll', leave, true);
	window.addEventListener('resize', leave);
	window.addEventListener('blur', leave);
	menu.focus({ preventScroll: true });
	return true;
};

export { openContextMenu };
export type { MenuItem };
