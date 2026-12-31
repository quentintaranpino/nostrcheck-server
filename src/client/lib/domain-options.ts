/**
 * The domains in a picker, told apart by what an address costs. With only one
 * kind of them there is nothing to tell, and they go without groups.
 */
interface DomainCost { requireinvite?: boolean; requirepayment?: boolean }

const GROUPS: { label: string; has: (info: DomainCost) => boolean }[] = [
	{ label: 'Free', has: info => !info.requirepayment && !info.requireinvite },
	{ label: 'Free with an invitation', has: info => !info.requirepayment && !!info.requireinvite },
	{ label: 'Paid once', has: info => !!info.requirepayment },
];

const groupDomains = (domains: { [domain: string]: DomainCost }): { label: string; names: string[] }[] =>
	GROUPS.map(({ label, has }) => ({ label, names: Object.keys(domains).filter(name => has(domains[name])) })).filter(group => group.names.length > 0);

/** Fills the picker and leaves chosen the domain of the page, or else the one it had. */
const fillDomains = (select: HTMLSelectElement, domains: { [domain: string]: DomainCost }): void => {
	const groups = groupDomains(domains);
	if (!groups.length) return;
	const has = (name: string): boolean => Object.prototype.hasOwnProperty.call(domains, name);
	const chosen = has(location.hostname) ? location.hostname : select.value;
	const options = (names: string[]): HTMLOptionElement[] => names.map(name => new Option(name, name));
	select.replaceChildren(...(groups.length == 1 ? options(groups[0].names) : groups.map(({ label, names }) => {
		const group = document.createElement('optgroup');
		group.label = label;
		group.append(...options(names));
		return group;
	})));
	if (has(chosen)) select.value = chosen;
};

export { fillDomains, groupDomains };
