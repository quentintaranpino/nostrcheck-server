/**
 * The numbers of the side bar of the dashboard: what waits in each section. The page prints
 * them, and what is done on it moves them.
 */

const shown = (count: number): string => count > 9999 ? `${Math.round(count / 1000)}k` : count.toLocaleString('en');

const badgeOf = (section: string): HTMLElement | null => document.querySelector<HTMLElement>(`[data-nav-count="${section}"]`);

/**
 * @param section - Slug of the section, as in its link.
 * @param count - What waits there now. Nothing hides the number.
 */
const setNavCount = (section: string, count: number): void => {
	const badge = badgeOf(section);
	if (!badge) return;
	const now = Math.max(0, count);
	badge.dataset.count = String(now);
	badge.textContent = shown(now);
	badge.title = `${now} to handle`;
	badge.hidden = now == 0;
};

/** Moves the number by so many, up or down. */
const moveNavCount = (section: string, by: number): void => {
	const badge = badgeOf(section);
	if (badge && by != 0) setNavCount(section, (Number(badge.dataset.count) || 0) + by);
};

export { setNavCount, moveNavCount };
