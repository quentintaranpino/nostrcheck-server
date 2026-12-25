/**
 * Shows a look on the open page before it is saved, with the code the server
 * uses (lib/frontend/theme.ts): what is seen is what will be served.
 *
 *   const preview = createAppearancePreview();
 *   preview.apply({ accentColor: '#1c9bd8', corners: 'soft' });  // the whole appearance section
 *   preview.clear();                                             // back to the saved one
 *   dressSample(card, presetLook(preset), 'dark');               // a small sample of another look
 */
import { lookCss, lookGrounds, lookVars, readLook, type Look, type ThemeName } from '../../lib/frontend/theme.js';

type Values = { [key: string]: unknown };

interface AppearancePreview {
	/** `values` is the whole appearance section, not only what changed. Keys can come with "appearance." in front. */
	apply: (values: Values) => void;
	clear: () => void;
}

const plainKeys = (values: Values): Values => Object.fromEntries(Object.entries(values).map(([key, value]) => [key.replace(/^appearance\./, ''), value]));

const createAppearancePreview = (): AppearancePreview => {
	const root = document.documentElement;
	const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
	// The look that is saved. Off while another is shown, or what this one leaves alone would show through.
	const saved = document.querySelector<HTMLLinkElement>('link[data-site-look]');
	// Not a <style>: the policy of the pages doesn't allow one.
	const sheet = new CSSStyleSheet();
	let before: { theme: string, color: string } | null = null;

	return {
		apply: values => {
			const look = readLook(plainKeys(values));
			if (!before) {
				before = { theme: root.dataset.theme || 'dark', color: meta?.content || '' };
				document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
			}
			sheet.replaceSync(lookCss(look));
			if (saved) saved.disabled = true;
			const theme = look.colorMode == 'system' ? before.theme : look.colorMode;
			root.dataset.theme = theme;
			if (meta) meta.content = lookGrounds(look)[theme == 'light' ? 'light' : 'dark'];
		},
		clear: () => {
			if (!before) return;
			if (saved) saved.disabled = false;
			document.adoptedStyleSheets = document.adoptedStyleSheets.filter(other => other != sheet);
			root.dataset.theme = before.theme;
			if (meta) meta.content = before.color;
			before = null;
		},
	};
};

/**
 * Gives one element another look than the page's: its tokens, its ground and its ink.
 * What is inside uses the same variables as any page.
 */
const dressSample = (element: HTMLElement, look: Look, theme: ThemeName): void => {
	const vars = lookVars(look, true);
	for (const [name, value] of Object.entries({ '--ground': 'none', ...vars.shared, ...vars[theme] })) element.style.setProperty(name, value);
	element.style.background = 'var(--ground) no-repeat var(--bg)';
	element.style.color = 'var(--ink)';
	element.style.fontFamily = 'var(--font-ui)';
	element.style.colorScheme = theme;
};

export { createAppearancePreview, dressSample };
export type { AppearancePreview };
