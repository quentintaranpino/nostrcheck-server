/**
 * The rules of the settings form, free of the DOM so they can be tested:
 * what counts as a change, what goes to the server for it and how it reads
 * in the review list.
 */

// data-kind of a row: the type of the setting (lib/frontend/settings/types.ts).
type FieldKind = 'text' | 'textarea' | 'markdown' | 'number' | 'password' | 'list' | 'order' | 'checkbox' | 'select' | 'choice' | 'color' | 'file' | 'fixed';

// How a change is applied: a config value, a stored secret removed, a new file, a file
// back to its default, or a domain's value removed so the global one applies again.
type ChangeAction = 'value' | 'clear' | 'file' | 'restore' | 'inherit';

interface Change {
	name: string;
	label: string;
	// Slug and name of the section it is in.
	section: string;
	sectionLabel: string;
	action: ChangeAction;
	from: string;
	to: string;
	// Why it can't be saved as it is, "" when it can.
	problem: string;
	// What the server receives. Unused for files.
	value: string | boolean | number | string[];
}

// Saving one of these changes what the server renders around the form
// (the domain picker, the side bar, how the site looks), so the page loads again.
const RELOAD_ON_CHANGE = ['multiTenancy', 'server.availableModules', 'appearance'];

// The ones that can cut the access of whoever is saving go after the rest.
const SAVE_LAST = ['redis.expireTime', 'environment', 'autoLogin', 'server.availableModules.frontend', 'server.availableModules.admin'];

const under = (name: string, key: string): boolean => name == key || name.startsWith(`${key}.`);

const listItems = (text: string): string[] => text.split(',').map(item => item.trim()).filter(item => item != '');

/**
 * Value sent to the server for a field, in the type the config holds it in.
 * @param kind - Kind of field.
 * @param current - Current value as text ("true" / "false" for a switch).
 * @param scale - For a number the page shows in a larger unit than the config: how many make one.
 * @returns The value for the request body.
 */
const wireValue = (kind: FieldKind, current: string, scale: number = 1): string | boolean | number | string[] => {
	if (kind == 'checkbox') return current == 'true';
	// Not a number after all: sent as typed, and the server says so.
	if (kind == 'number' && current.trim() != '' && Number.isFinite(Number(current))) return scale == 1 ? Number(current) : Math.round(Number(current) * scale);
	if (kind == 'list' || kind == 'order') return listItems(current);
	return current;
};

/**
 * Whether two values of a field are the same one, written the same way or not.
 * @param kind - Kind of field.
 * @param a - A value as text.
 * @param b - The other one.
 */
const sameValue = (kind: FieldKind, a: string, b: string): boolean => {
	if (kind == 'color') return a.trim().replace(/^#/, '').toLowerCase() == b.trim().replace(/^#/, '').toLowerCase();
	if (kind == 'list' || kind == 'order') return listItems(a).join(',') == listItems(b).join(',');
	return a == b;
};

/**
 * Whether saving a field needs the page to load again.
 * @param name - Dotted config path of the field.
 * @returns True for the fields in RELOAD_ON_CHANGE and anything under them, but not the texts of the pages.
 */
const needsReload = (name: string): boolean => RELOAD_ON_CHANGE.some(key => under(name, key)) && !under(name, 'appearance.pages');

/**
 * The changes in the order they are sent: those of SAVE_LAST at the end.
 * @param changes - The pending changes.
 */
const saveOrder = <T extends { name: string }>(changes: T[]): T[] => {
	const place = (change: T): number => SAVE_LAST.findIndex(key => under(change.name, key));
	return [...changes].sort((a, b) => place(a) - place(b));
};

/**
 * A value as the review list shows it. Never called with a secret.
 * @param kind - Kind of field.
 * @param value - The value as text.
 * @returns Text for the list.
 */
const displayValue = (kind: FieldKind, value: string): string => {
	if (kind == 'checkbox') return value == 'true' ? 'On' : 'Off';
	return value == '' ? 'empty' : value;
};

/**
 * Why a control can't be saved, from what the browser found wrong with it.
 * @param validity - The flags of the control.
 * @param rule - What the field takes, for a pattern ("A colour like #a575ff").
 * @param min - The smallest number it takes, "" for none.
 * @param max - The largest one.
 * @returns The reason, "" when nothing is wrong.
 */
const problemOf = (validity: { valueMissing: boolean; badInput: boolean; patternMismatch: boolean; rangeUnderflow: boolean; rangeOverflow: boolean }, rule: string, min: string, max: string): string => {
	if (validity.badInput) return 'This has to be a number';
	if (validity.valueMissing) return 'This can\'t be empty';
	if (validity.rangeUnderflow) return `The smallest value is ${min}`;
	if (validity.rangeOverflow) return `The largest value is ${max}`;
	if (validity.patternMismatch) return rule || 'This is not in the right format';
	return '';
};

/**
 * "1 change", "3 changes".
 * @param count - How many.
 * @returns The count with its noun.
 */
const countLabel = (count: number): string => {
	return `${count} ${count == 1 ? 'change' : 'changes'}`;
};

/**
 * The changes by section, in the order of the page.
 * @param changes - The pending changes.
 * @returns One group per section that has any.
 */
const bySection = (changes: Change[]): { slug: string; label: string; changes: Change[] }[] => {
	const groups: { slug: string; label: string; changes: Change[] }[] = [];
	for (const change of changes) {
		let group = groups.find(item => item.slug == change.section);
		if (!group) groups.push(group = { slug: change.section, label: change.sectionLabel, changes: [] });
		group.changes.push(change);
	}
	return groups;
};

export { listItems, wireValue, sameValue, needsReload, saveOrder, displayValue, problemOf, countLabel, bySection };
export type { Change, ChangeAction, FieldKind };
