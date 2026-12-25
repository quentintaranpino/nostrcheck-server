/**
 * The balloons: short messages over the page that leave by themselves.
 *
 *   toast('3 changes saved');
 *   toast('The relay did not answer', { tone: 'bad' });             // stays until closed
 *   const wait = toast('Talking to Cloudflare…', { tone: 'busy' }); // stays until it changes
 *   wait.update('Rules created', 'ok');
 *   keepToast('2 changes saved'); location.reload();                // shown by showKept() after
 */
import { el, icon, iconButton } from './dom.js';

type ToastTone = 'info' | 'ok' | 'bad' | 'busy';
interface ToastOptions { tone?: ToastTone; timeout?: number }
interface Toast { update: (text: string, tone?: ToastTone) => void; close: () => void }

const MOST = 4;
const SHOWN_MS = 4000;
const LEAVING_MS = 180;
const KEPT = 'nc-toast';
const ICONS: { [key in ToastTone]: string } = { info: 'info', ok: 'check-circle', bad: 'alert', busy: '' };

// One for the page, in the top layer: over an open dialog too.
const stack = (): HTMLElement => {
	let box = document.querySelector<HTMLElement>('[data-toasts]');
	if (!box) {
		box = el('div', 'nc-toasts');
		box.dataset.toasts = '';
		box.setAttribute('role', 'status');
		box.setAttribute('aria-live', 'polite');
		box.setAttribute('popover', 'manual');
		document.body.append(box);
	}
	if (typeof box.showPopover == 'function') {
		if (box.matches(':popover-open')) box.hidePopover();
		box.showPopover();
	}
	return box;
};

/**
 * Shows a balloon.
 * @param text - What it says, plain text.
 * @param options - `tone`: info, ok, bad or busy; `timeout`: ms on screen, 0 to
 * stay. Bad and busy ones stay unless it is given.
 * @returns How to change it or close it.
 */
const toast = (text: string, options: ToastOptions = {}): Toast => {
	const box = stack();
	const item = el('div', 'nc-toast');
	const mark = el('span', 'nc-toast-mark');
	const words = el('p', '');
	const close = iconButton('nc-toast-close', 'Close', 'x');
	item.append(mark, words, close);

	let timer = 0;
	let life = 0;
	const leave = (): void => {
		clearTimeout(timer);
		item.dataset.leaving = '';
		setTimeout(() => item.remove(), LEAVING_MS);
	};
	const count = (): void => {
		clearTimeout(timer);
		if (life > 0) timer = window.setTimeout(leave, life);
	};
	const paint = (message: string, tone: ToastTone, timeout?: number): void => {
		item.dataset.tone = tone;
		mark.replaceChildren(...(ICONS[tone] ? [icon(ICONS[tone])] : []));
		words.textContent = message;
		life = timeout ?? (tone == 'bad' || tone == 'busy' ? 0 : SHOWN_MS);
		count();
	};

	close.addEventListener('click', leave);
	// It waits while someone is reading it.
	item.addEventListener('pointerenter', () => clearTimeout(timer));
	item.addEventListener('pointerleave', count);

	paint(text, options.tone || 'info', options.timeout);
	box.prepend(item);
	while (box.children.length > MOST) box.lastElementChild?.remove();
	return { update: (message, tone = 'info') => paint(message, tone), close: leave };
};

/** Leaves a balloon for the next page, when this one is about to reload. */
const keepToast = (text: string): void => {
	try { sessionStorage.setItem(KEPT, text); } catch { /* storage blocked: it goes without */ }
};

/** Shows the balloon the page before left, if there is one. */
const showKept = (): void => {
	try {
		const text = sessionStorage.getItem(KEPT);
		if (!text) return;
		sessionStorage.removeItem(KEPT);
		toast(text, { tone: 'ok' });
	} catch { /* storage blocked */ }
};

export { toast, keepToast, showKept };
export type { Toast, ToastOptions, ToastTone };
