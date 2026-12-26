/**
 * Directory page: the domain and order dropdowns submit on change. Missing profiles
 * are filled by behaviors/profile-fill.ts.
 */

const initDirectory = (): void => {
	const filters = document.querySelector<HTMLFormElement>('[data-dir-filters]');
	for (const select of filters?.querySelectorAll<HTMLSelectElement>('[data-dir-autosubmit]') || []) select.addEventListener('change', () => filters?.requestSubmit());
};

export { initDirectory };
