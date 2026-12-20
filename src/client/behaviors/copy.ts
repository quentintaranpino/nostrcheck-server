/**
 * Copy buttons: any [data-copy] puts its value on the clipboard and says so
 * for a moment, in the button's own label.
 */
const initCopy = (): void => {
	for (const button of document.querySelectorAll<HTMLButtonElement>('[data-copy]')) {
		const label = button.textContent || 'Copy';
		let timer = 0;
		button.addEventListener('click', async () => {
			try {
				await navigator.clipboard.writeText(button.dataset.copy || '');
				button.textContent = 'Copied';
				button.setAttribute('data-copied', '');
			} catch {
				button.textContent = 'Copy failed';
			}
			clearTimeout(timer);
			timer = window.setTimeout(() => {
				button.textContent = label;
				button.removeAttribute('data-copied');
			}, 1600);
		});
	}
};

export { initCopy };
