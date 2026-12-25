/**
 * The storage and balance of the account side menu, taken again from a freshly
 * rendered page: one template, the EJS.
 */
const swapAccountSide = (fresh: Document): void => {
	const next = fresh.querySelector('[data-acs-plan]');
	if (next) document.querySelector('[data-acs-plan]')?.replaceWith(document.importNode(next, true));
};

export { swapAccountSide };
