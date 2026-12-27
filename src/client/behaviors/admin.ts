import { askToLeave } from '../lib/leave-guard.js';

/**
 * Admin shell (layout/admin-nav.ejs): the side bar folds under a button on a
 * narrow screen, and the tenant picker switches as soon as a domain is chosen.
 */
const initAdmin = (): void => {

	const side = document.querySelector<HTMLElement>('[data-adm-side]');
	const toggle = side?.querySelector<HTMLButtonElement>('[data-adm-toggle]');
	if (side && toggle) {
		side.setAttribute('data-ready', '');
		toggle.addEventListener('click', () => {
			const open = side.toggleAttribute('data-open');
			toggle.setAttribute('aria-expanded', String(open));
		});
	}

	const scope = document.querySelector<HTMLFormElement>('[data-adm-scope]');
	if (scope) {
		scope.setAttribute('data-auto', '');
		// An empty name=domain would leave "?domain=" in the URL: go without it.
		scope.addEventListener('change', async () => {
			const select = scope.querySelector<HTMLSelectElement>('select');
			const domain = select ? select.value : '';
			if (await askToLeave()) location.href = domain ? `${scope.action}?domain=${encodeURIComponent(domain)}` : scope.action;
			// They stay: the page is of the domain it was.
			else if (select) select.value = [...select.options].find(option => option.defaultSelected)?.value || '';
		});
	}
};

export { initAdmin };
