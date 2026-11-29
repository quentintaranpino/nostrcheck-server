/**
 * Directory page: the domain dropdown submits on change. Missing profiles
 * are filled by behaviors/profile-fill.ts.
 */

const initDirectory = (): void => {
	const filters = document.querySelector<HTMLFormElement>('[data-dir-filters]');
	filters?.querySelector<HTMLSelectElement>('[data-dir-autosubmit]')?.addEventListener('change', () => filters.requestSubmit());
};

export { initDirectory };
