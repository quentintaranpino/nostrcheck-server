// Mirrors --bg per theme; scripts/check-contrast.mjs fails the build if these
// drift from the tokens. The same two values live in layout/head.ejs.
const THEME_COLOR = { dark: '#0f0e11', light: '#fcfbfe' };

type Theme = 'dark' | 'light';

const readSaved = (): string | null => {
	try { return localStorage.getItem('theme'); } catch { return null; }
};

/**
 * Theme toggle. Reads and writes the same localStorage key and the same
 * data-bs-theme attribute as the legacy pages, so the choice survives a jump
 * between both. The first paint is handled by the inline script in the head.
 * A switch by hand grows the new theme from the button as a circle; the
 * first paint and following the OS switch at once.
 */
const initTheme = (): void => {

	const root = document.documentElement;
	const button = document.querySelector<HTMLButtonElement>('[data-theme-toggle]');

	const paint = (theme: Theme): void => {
		root.setAttribute('data-bs-theme', theme);
		document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLOR[theme]);
		// The label names the current theme so the control has state.
		button?.setAttribute('aria-pressed', String(theme == 'dark'));
		button?.setAttribute('aria-label', theme == 'dark' ? 'Dark theme, switch to light' : 'Light theme, switch to dark');
	};

	paint(root.getAttribute('data-bs-theme') == 'light' ? 'light' : 'dark');

	// View Transitions snapshot the page, so the reveal is one clip-path on the
	// new snapshot instead of a colour transition on every element. No support
	// or reduced motion: the switch is instant.
	const reveal = (next: Theme): void => {
		const swap = (): void => {
			paint(next);
			try { localStorage.setItem('theme', next); } catch { /* private mode */ }
		};
		const doc = document as Document & { startViewTransition?: (update: () => void) => { ready: Promise<void> } };
		if (!doc.startViewTransition || !button || matchMedia('(prefers-reduced-motion: reduce)').matches) { swap(); return; }
		const box = button.getBoundingClientRect();
		const x = box.left + box.width / 2;
		const y = box.top + box.height / 2;
		const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
		doc.startViewTransition(swap).ready.then(() => {
			root.animate(
				{ clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
				{ duration: 450, easing: 'cubic-bezier(0.16, 1, 0.3, 1)', pseudoElement: '::view-transition-new(root)' }
			);
		}).catch(() => { /* skipped transition: the theme is already swapped */ });
	};

	button?.addEventListener('click', () => reveal(root.getAttribute('data-bs-theme') == 'dark' ? 'light' : 'dark'));

	// Follow the OS while the user hasn't picked a side, same as legacy.
	matchMedia('(prefers-color-scheme: dark)').addEventListener('change', e => {
		const saved = readSaved();
		if (saved == 'dark' || saved == 'light') return;
		paint(e.matches ? 'dark' : 'light');
	});
};

export { initTheme };
