// The signed-in avatar of the bars: a picture that doesn't load gives way to
// the first letter of the name.

export const initAvatars = (): void => {
	for (const img of document.querySelectorAll<HTMLImageElement>('img[data-avatar]')) {
		const swap = (): void => {
			const letter = document.createElement('span');
			letter.className = 'nc-avatar nc-avatar-initial';
			letter.dataset.size = img.dataset.size || '';
			letter.setAttribute('aria-hidden', 'true');
			letter.textContent = img.dataset.avatar || '';
			img.replaceWith(letter);
		};
		// It may have failed before this script ran.
		if (img.complete && img.naturalWidth == 0) swap();
		else img.addEventListener('error', swap, { once: true });
	}
};
