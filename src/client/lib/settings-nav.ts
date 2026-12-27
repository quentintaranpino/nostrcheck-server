/**
 * Moving around the settings: every section is in the page and only one is in
 * sight. The side bar, the links between sections, the back button and the
 * search go through here.
 */
import { find, hiddenBy } from './settings-form.js';
import { bySection } from './settings-values.js';
import type { Change } from './settings-values.js';

const page = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-settings]');
const sectionOf = (slug: string): HTMLElement | null => page()?.querySelector<HTMLElement>(`[data-section="${CSS.escape(slug)}"]`) || null;
const shownSection = (): string => page()?.querySelector<HTMLElement>('[data-section]:not([hidden])')?.dataset.section || '';

// Where each section was left, for the back button.
const scrolls = new Map<string, number>();

const slugOf = (path: string): string => /^\/settings\/([\w-]+)$/.exec(path)?.[1] || '';

const links = (): HTMLAnchorElement[] => [...document.querySelectorAll<HTMLAnchorElement>('[data-adm-sections] a')];

const foldSide = (label: string): void => {
	const side = document.querySelector<HTMLElement>('[data-adm-side]');
	side?.removeAttribute('data-open');
	const toggle = side?.querySelector<HTMLElement>('[data-adm-toggle]');
	toggle?.setAttribute('aria-expanded', 'false');
	const name = toggle?.querySelector('strong');
	if (name) name.textContent = label;
};

const show = (slug: string): boolean => {
	const next = sectionOf(slug);
	const root = page();
	if (!next || !root) return false;
	scrolls.set(shownSection(), window.scrollY);
	for (const section of root.querySelectorAll<HTMLElement>('[data-section]')) section.hidden = section != next;

	const label = next.dataset.title || '';
	document.title = `${label} · ${root.dataset.baseTitle || ''}`;
	for (const link of links()) {
		if (slugOf(link.pathname) == slug) link.setAttribute('aria-current', 'page');
		else link.removeAttribute('aria-current');
	}
	// Another domain opens on the section being read.
	document.querySelector('[data-adm-scope]')?.setAttribute('action', `/settings/${slug}`);
	foldSide(label);
	document.dispatchEvent(new Event('settings-section'));
	return true;
};

/**
 * Opens a section, as a visit to its address.
 * @param slug - Slug of the section.
 * @param focus - False to leave the focus and the scroll to the caller.
 * @returns False when there is no such section.
 */
const openSection = (slug: string, focus: boolean = true): boolean => {
	if (slug != shownSection()) {
		if (!show(slug)) return false;
		history.pushState(null, '', `/settings/${slug}${location.search}`);
	} else {
		foldSide(sectionOf(slug)?.dataset.title || '');
	}
	if (focus) {
		window.scrollTo(0, 0);
		sectionOf(slug)?.querySelector<HTMLElement>('h1')?.focus({ preventScroll: true });
	}
	return true;
};

/**
 * Opens the section of a setting and puts the focus on it. One that isn't there
 * because of another takes to that other one.
 * @param name - Dotted config path of the setting.
 */
const openSetting = (name: string): void => {
	const field = find(name);
	if (!field) return;
	const controller = hiddenBy(field.row);
	if (controller != '') return openSetting(controller);
	openSection(field.row.closest<HTMLElement>('[data-section]')?.dataset.section || '', false);
	// The settings of a plugin are in a dialog of its own, some of them folded.
	const dialog = field.row.closest('dialog');
	if (dialog && !dialog.open) dialog.showModal();
	const folded = field.row.closest('details');
	if (folded) folded.open = true;
	field.row.scrollIntoView({ block: 'center' });
	const control = field.controls.find(item => item instanceof HTMLInputElement && item.checked && item.type == 'radio') || field.controls[0];
	control?.focus({ preventScroll: true });
	// The mark fades by itself; taking it off lets it run again.
	field.row.setAttribute('data-found', '');
	setTimeout(() => field.row.removeAttribute('data-found'), 1600);
};

/**
 * Says next to each section how many changes it has pending.
 * @param changes - The pending changes.
 */
const paintNav = (changes: Change[]): void => {
	const groups = bySection(changes);
	for (const link of links()) {
		const count = groups.find(group => group.slug == slugOf(link.pathname))?.changes.length || 0;
		let mark = link.querySelector<HTMLElement>('.nc-side-count');
		if (count == 0) { mark?.remove(); continue; }
		if (!mark) {
			mark = document.createElement('span');
			mark.className = 'nc-side-count';
			const words = document.createElement('span');
			words.className = 'nc-sr';
			words.textContent = ' not saved';
			mark.append('', words);
			link.append(mark);
		}
		if (mark.firstChild) mark.firstChild.textContent = String(count);
	}
};

/**
 * Takes over the links between sections and the back button.
 */
const initNavigation = (): void => {
	document.addEventListener('click', e => {
		if (e.defaultPrevented || e.button != 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
		const link = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>('a[href]') : null;
		if (!link || link.target != '' || link.hash != '' || link.origin != location.origin) return;
		// The same domain, or none: a link to another scope is a real visit.
		const slug = slugOf(link.pathname);
		if (slug == '' || link.search != location.search) return;
		if (openSection(slug)) e.preventDefault();
	});

	window.addEventListener('popstate', () => {
		const slug = slugOf(location.pathname);
		// Also fires for the #links inside a section: the browser handles those.
		if (slug == shownSection() || !show(slug)) return;
		window.scrollTo(0, scrolls.get(slug) || 0);
	});
};

export { initNavigation, shownSection, openSection, openSetting, paintNav };
