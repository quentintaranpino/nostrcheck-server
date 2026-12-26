/**
 * Copy buttons: any [data-copy], there from the start or added later, puts its
 * value on the clipboard. Its icon turns into a check for a moment and a hidden
 * live region says it, so nothing around the button moves.
 * Markup: components/copy.ejs, or lib/copy-button.ts from a script. A button with
 * words instead of the icon has data-copy-text, and says it in them.
 */
const SHOWN_MS = 1600;
const timers = new WeakMap<HTMLElement, number>();

// Inside the open dialog, if there is one: the rest of the page is out of reach then.
const announce = (button: HTMLElement, text: string): void => {
	const live = document.createElement('span');
	live.className = 'nc-sr';
	live.setAttribute('aria-live', 'polite');
	(button.closest('dialog') || document.body).append(live);
	window.setTimeout(() => { live.textContent = text; }, 30);
	window.setTimeout(() => live.remove(), SHOWN_MS);
};

const copy = async (button: HTMLElement): Promise<void> => {
	let ok = true;
	try { await navigator.clipboard.writeText(button.dataset.copy || ''); } catch { ok = false; }
	const icon = button.querySelector<SVGUseElement>('[data-copy-icon]');
	const title = button.dataset.copyTitle ?? button.title;
	button.dataset.copyTitle = title;
	icon?.setAttribute('href', (icon.getAttribute('href') || '').replace(/#.*$/, ok ? '#check-circle' : '#alert'));
	const words = button.dataset.copyText !== undefined ? (button.dataset.copyWords ??= button.textContent || '') : null;
	if (words != null) button.textContent = ok ? 'Copied' : 'Not copied';
	button.title = ok ? 'Copied' : 'The browser did not allow it';
	button.dataset.copied = ok ? 'yes' : 'no';
	announce(button, ok ? 'Copied' : 'It could not be copied');
	clearTimeout(timers.get(button));
	timers.set(button, window.setTimeout(() => {
		icon?.setAttribute('href', (icon.getAttribute('href') || '').replace(/#.*$/, '#copy'));
		if (words != null) button.textContent = words;
		button.title = title;
		delete button.dataset.copied;
	}, SHOWN_MS));
};

const initCopy = (): void => {
	document.addEventListener('click', event => {
		const button = (event.target as Element | null)?.closest?.<HTMLElement>('[data-copy]');
		if (button) copy(button);
	});
};

export { initCopy };
