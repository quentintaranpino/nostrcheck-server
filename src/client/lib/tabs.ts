/** Tabs with the keyboard: arrows, Home and End move and select, as the ARIA pattern asks. */
const wireTabs = (tabs: HTMLButtonElement[], select: (tab: HTMLButtonElement) => void): void => {
	for (const tab of tabs) {
		tab.addEventListener('click', () => select(tab));
		tab.addEventListener('keydown', event => {
			const i = tabs.indexOf(tab);
			const target = event.key == 'ArrowRight' ? tabs[(i + 1) % tabs.length]
				: event.key == 'ArrowLeft' ? tabs[(i - 1 + tabs.length) % tabs.length]
				: event.key == 'Home' ? tabs[0] : event.key == 'End' ? tabs[tabs.length - 1] : null;
			if (!target) return;
			event.preventDefault();
			select(target);
			target.focus();
		});
	}
};

export { wireTabs };
