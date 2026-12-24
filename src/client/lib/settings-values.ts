/**
 * The rules of the settings form, free of the DOM so they can be tested:
 * what counts as a change, what goes to the server for it and how it reads
 * in the review list.
 */

type ControlKind = 'text' | 'checkbox' | 'file';

// How the config holds a value that the form shows as text.
type StoredType = '' | 'number' | 'list';

// How a change is applied: a config value, a new file, a file back to its default
// or a tenant value removed so the global one applies again.
type ChangeAction = 'value' | 'file' | 'restore' | 'inherit';

interface Change {
	name: string;
	label: string;
	action: ChangeAction;
	from: string;
	to: string;
	secret: boolean;
	// Why it can't be saved as it is, "" when it can.
	problem: string;
	// What /admin/updatesettings receives as "value". Unused for files.
	value: string | boolean | number | string[];
}

// Saving one of these changes what the server renders around the form
// (the tenant picker, the logo, the side bar), so the page loads again.
const RELOAD_ON_CHANGE = ['multiTenancy', 'appearance.server.logo.light', 'appearance.server.logo.dark', 'server.availableModules'];

/**
 * Value sent to the server for a control, in the type the config already
 * holds it in, so saving a field never turns a number or a list into text.
 * @param kind - Kind of control.
 * @param current - Current value as a string ("true" / "false" for a switch).
 * @param stored - Type of the value in the config: "number", "list" or "" for text.
 * @returns The value for the request body.
 */
const wireValue = (kind: ControlKind, current: string, stored: StoredType = ''): string | boolean | number | string[] => {
	if (kind == 'checkbox') return current == 'true';
	// Not a number after all: send what was typed and let the server keep it.
	if (stored == 'number' && current.trim() != '' && Number.isFinite(Number(current))) return Number(current);
	if (stored == 'list') return current.split(',').map(item => item.trim()).filter(item => item != '');
	return current;
};

/**
 * Whether saving a field needs the page to load again.
 * @param name - Dotted config path of the field.
 * @returns True for the fields in RELOAD_ON_CHANGE and anything under them.
 */
const needsReload = (name: string): boolean => {
	return RELOAD_ON_CHANGE.some(key => name == key || name.startsWith(`${key}.`));
};

/**
 * A value as the review list shows it.
 * @param kind - Kind of control.
 * @param value - The value as a string.
 * @param secret - True for password fields: the value is never printed.
 * @param fresh - True for the value being saved, false for the one it replaces.
 * @returns Text for the list.
 */
const displayValue = (kind: ControlKind, value: string, secret: boolean, fresh: boolean = false): string => {
	if (kind == 'checkbox') return value == 'true' ? 'On' : 'Off';
	if (value == '') return 'empty';
	if (secret) return fresh ? 'new value, hidden' : 'current value, hidden';
	return value;
};

/**
 * Why a control can't be saved, from what the browser found wrong with it.
 * @param validity - The flags of the control.
 * @param rule - What the field takes, for a pattern ("A colour like #a575ff").
 * @param min - The smallest number it takes, "" for none.
 * @returns The reason, "" when nothing is wrong.
 */
const problemOf = (validity: { valueMissing: boolean; badInput: boolean; patternMismatch: boolean; rangeUnderflow: boolean }, rule: string, min: string): string => {
	if (validity.badInput) return 'This has to be a number';
	if (validity.valueMissing) return 'This can\'t be empty';
	if (validity.rangeUnderflow) return `The smallest value is ${min}`;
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

export { wireValue, needsReload, displayValue, problemOf, countLabel, RELOAD_ON_CHANGE };
export type { Change, ChangeAction, ControlKind, StoredType };
