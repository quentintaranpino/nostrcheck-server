/**
 * The sheets of a phone: the sections of an area (layout/section-menu.ejs) and the
 * menu of the site (layout/tabbar.ejs). The browser opens and closes them; this takes
 * to the page one is in, and closes them when the screen gets wide.
 */
const initSheet = (sheet: HTMLElement): void => {
	if (!('showPopover' in sheet)) return;
	sheet.addEventListener('toggle', e => {
		if ((e as ToggleEvent).newState != 'open') return;
		const here = sheet.querySelector<HTMLElement>('.nc-side [aria-current]');
		here?.scrollIntoView({ block: 'nearest' });
		here?.focus({ preventScroll: true });
	});
	matchMedia('(min-width: 921px)').addEventListener('change', e => {
		if (e.matches && sheet.matches(':popover-open')) sheet.hidePopover();
	});
};

export { initSheet };
