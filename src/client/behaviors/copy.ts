/**
 * Copy buttons: any [data-copy] puts its value on the clipboard and says so
 * for a moment, in the button's own label. With [data-copy-keep] the label
 * stays (it is the value itself): the icon turns into a check and a hidden
 * live region says it, so nothing around the button moves.
 */
let live: HTMLElement | null = null;
const announce = (text: string): void => {
	if (!live) {
		live = document.createElement('span');
		live.className = 'nc-sr';
		live.setAttribute('aria-live', 'polite');
		document.body.append(live);
	}
	live.textContent = '';
	window.setTimeout(() => { if (live) live.textContent = text; }, 30);
};

const initCopy = (): void => {
	for (const button of document.querySelectorAll<HTMLButtonElement>('[data-copy]')) {
		const keep = button.hasAttribute('data-copy-keep');
		const icon = button.querySelector<SVGUseElement>('[data-copy-icon]');
		const iconHref = icon?.getAttribute('href') || '';
		const label = button.textContent || 'Copy';
		let timer = 0;
		button.addEventListener('click', async () => {
			let ok = true;
			try {
				await navigator.clipboard.writeText(button.dataset.copy || '');
			} catch {
				ok = false;
			}
			if (keep) {
				if (ok && icon) icon.setAttribute('href', iconHref.replace(/#.*$/, '#check-circle'));
				announce(ok ? 'Copied' : 'Copy failed');
			} else {
				button.textContent = ok ? 'Copied' : 'Copy failed';
			}
			if (ok) button.setAttribute('data-copied', '');
			clearTimeout(timer);
			timer = window.setTimeout(() => {
				if (keep) { if (icon) icon.setAttribute('href', iconHref); }
				else button.textContent = label;
				button.removeAttribute('data-copied');
			}, 1600);
		});
	}
};

export { initCopy };
