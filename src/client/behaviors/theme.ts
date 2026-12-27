type Theme = 'dark' | 'light';

const readSaved = (): string | null => {
	try { return localStorage.getItem('theme'); } catch { return null; }
};

/**
 * Theme toggle. Reads and writes the same localStorage key and the same
 * data-theme attribute the script in layout/head sets, so the choice survives a jump
 * between both. The first paint is handled by the inline script in the head.
 * The page switches at once; only the icon turns (components/nav.css).
 */
const initTheme = (): void => {

	const root = document.documentElement;
	// --bg of each theme and what the site opens in, written by layout/head.
	const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
	const button = document.querySelector<HTMLButtonElement>('[data-theme-toggle]');

	const paint = (theme: Theme): void => {
		root.setAttribute('data-theme', theme);
		meta?.setAttribute('content', meta.dataset[theme] || '');
		// The label names the current theme so the control has state.
		button?.setAttribute('aria-pressed', String(theme == 'dark'));
		button?.setAttribute('aria-label', theme == 'dark' ? 'Dark theme, switch to light' : 'Light theme, switch to dark');
	};

	paint(root.getAttribute('data-theme') == 'light' ? 'light' : 'dark');

	button?.addEventListener('click', () => {
		const next: Theme = root.getAttribute('data-theme') == 'dark' ? 'light' : 'dark';
		// No fades in the change: a bar of the old color over the new page looks broken.
		root.setAttribute('data-switching', '');
		paint(next);
		requestAnimationFrame(() => requestAnimationFrame(() => root.removeAttribute('data-switching')));
		try { localStorage.setItem('theme', next); } catch { /* private mode */ }
	});

	// Follow the OS while neither the user nor the site picked a side.
	matchMedia('(prefers-color-scheme: dark)').addEventListener('change', e => {
		const saved = readSaved();
		if (saved == 'dark' || saved == 'light' || meta?.dataset.mode != 'system') return;
		paint(e.matches ? 'dark' : 'light');
	});
};

export { initTheme };
