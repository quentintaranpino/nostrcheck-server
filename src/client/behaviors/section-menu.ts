/**
 * The sections of an area on a phone (layout/section-menu.ejs). The browser opens
 * and closes the sheet; this takes to the section one is in, and closes it when
 * the screen gets wide and the list goes back to its column.
 */
const initSectionMenu = (sheet: HTMLElement): void => {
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

export { initSectionMenu };
