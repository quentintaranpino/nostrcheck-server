/** The Show button next to a password (`data-reveal`, in the same group as its input). */
const initReveal = (root: ParentNode): void => {
	for (const button of root.querySelectorAll<HTMLButtonElement>('[data-reveal]')) {
		const input = button.parentElement?.querySelector<HTMLInputElement>('input');
		if (!input) continue;
		button.addEventListener('click', () => {
			const show = input.type == 'password';
			input.type = show ? 'text' : 'password';
			button.textContent = show ? 'Hide' : 'Show';
			// With a label of its own, the label says it. Both would be read as the opposite.
			if (button.hasAttribute('aria-label')) button.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
			else button.setAttribute('aria-pressed', String(show));
		});
	}
};

export { initReveal };
