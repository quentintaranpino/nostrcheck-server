/**
 * The settings form as the page holds it: which controls are tracked, what
 * changed since the page loaded and how a saved change is settled. The
 * changes bar (islands/settings) drives it; the markup comes from
 * components/admin/field.ejs.
 */
import { displayValue, problemOf, wireValue } from './settings-values.js';
import type { Change, ControlKind } from './settings-values.js';

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

// Files asked to go back to their default, by field name.
const restores = new Set<string>();

// Tenant values asked to be removed so the global one applies, by field name.
const inherits = new Set<string>();

const form = (): HTMLFormElement | null => document.querySelector<HTMLFormElement>('[data-settings-form]');

const controls = (): Control[] => {
	const root = form();
	if (!root) return [];
	return [...root.querySelectorAll<Control>('[data-initial][name]')].filter(control => !control.disabled);
};

const kindOf = (control: Control): ControlKind => {
	if (control instanceof HTMLInputElement && control.type == 'checkbox') return 'checkbox';
	if (control instanceof HTMLInputElement && control.type == 'file') return 'file';
	return 'text';
};

const currentOf = (control: Control): string => {
	if (control instanceof HTMLInputElement && control.type == 'checkbox') return String(control.checked);
	if (control instanceof HTMLInputElement && control.type == 'file') {
		if (control.files && control.files.length > 0) return control.files[0].name;
		return restores.has(control.name) ? 'the default' : '';
	}
	return control.value;
};

// A colour input always answers in lowercase; "#FF66B2" in the config is the same colour.
const same = (control: Control, a: string, b: string): boolean => {
	return control.type == 'color' ? a.toLowerCase() == b.toLowerCase() : a == b;
};

const rowOf = (control: Element): HTMLElement | null => control.closest<HTMLElement>('[data-field]');

const labelOf = (control: Control): string => {
	return control.dataset.label || rowOf(control)?.querySelector('.nc-set-label')?.textContent?.trim() || control.name;
};

const problemIn = (control: Control): string => problemOf(control.validity, control.title, control instanceof HTMLInputElement ? control.min : '');

const isSecret = (control: Control): boolean => control.dataset.secret != undefined || control.type == 'password';

// A secret opens empty, so what it replaces is known only as stored or not.
const secretFrom = (control: Control): string => control.dataset.stored != undefined ? 'stored value, hidden' : 'empty';

// Asked back to global and still showing what global holds: typing something else takes the request back.
const inheriting = (control: Control): boolean => {
	if (!inherits.has(control.name) || control.dataset.own == undefined) return false;
	return isSecret(control) ? control.value == '' : same(control, currentOf(control), control.dataset.global || '');
};

/**
 * Everything that differs from what the page loaded with.
 * @returns One entry per changed control, in page order.
 */
const pendingChanges = (): Change[] => {
	const changes: Change[] = [];
	for (const control of controls()) {
		const kind = kindOf(control);
		const from = control.dataset.initial || '';
		const to = currentOf(control);
		const secret = isSecret(control);
		if (inheriting(control)) {
			changes.push({
				name: control.name,
				label: labelOf(control),
				action: 'inherit',
				from: secret ? secretFrom(control) : displayValue(kind, from, false),
				to: secret ? 'the global value' : `the global value, ${displayValue(kind, control.dataset.global || '', false)}`,
				secret,
				problem: '',
				value: '',
			});
			continue;
		}
		// Letters in a number field read as empty: the browser knows better.
		if (same(control, from, to) && !control.validity.badInput) continue;
		changes.push({
			name: control.name,
			label: labelOf(control),
			action: kind != 'file' ? 'value' : restores.has(control.name) && to == 'the default' ? 'restore' : 'file',
			from: kind == 'file' ? 'current image' : secret ? secretFrom(control) : displayValue(kind, from, secret),
			to: kind == 'file' ? to : displayValue(kind, to, secret, true),
			secret,
			problem: kind == 'text' ? problemIn(control) : '',
			value: wireValue(kind, to, control.dataset.type == 'number' || control.dataset.type == 'list' ? control.dataset.type : ''),
		});
	}
	return changes;
};

const find = (name: string): Control | null => controls().find(control => control.name == name) || null;

const announce = (control: Control): void => {
	control.dispatchEvent(new Event('input', { bubbles: true }));
	control.dispatchEvent(new Event('change', { bubbles: true }));
};

const setValue = (control: Control, value: string): void => {
	if (control instanceof HTMLInputElement && control.type == 'checkbox') control.checked = value == 'true';
	else if (control instanceof HTMLInputElement && control.type == 'file') {
		control.value = '';
		restores.delete(control.name);
	}
	else control.value = value;
	announce(control);
};

/**
 * Puts a field back to what the page loaded with.
 * @param name - Dotted config path of the field.
 */
const revert = (name: string): void => {
	inherits.delete(name);
	const control = find(name);
	if (control) setValue(control, control.dataset.initial || '');
};

/**
 * Puts every control of a row back to the value all domains inherit. A value
 * the tenant holds itself is staged to be removed, not saved as a copy.
 * @param row - The `[data-field]` row.
 */
const resetToGlobal = (row: HTMLElement): void => {
	for (const control of row.querySelectorAll<Control>('[data-initial][name]')) {
		if (control.disabled || (control.dataset.global == undefined && !isSecret(control))) continue;
		if (control.dataset.own != undefined) inherits.add(control.name);
		setValue(control, isSecret(control) ? '' : control.dataset.global || '');
	}
};

/**
 * Stages a file field to go back to its default image, or takes that back.
 * @param name - Field name.
 * @param on - True to stage it.
 */
const stageRestore = (name: string, on: boolean): void => {
	const control = find(name);
	if (!(control instanceof HTMLInputElement)) return;
	control.value = '';
	if (on) restores.add(name); else restores.delete(name);
	announce(control);
};

const isRestoreStaged = (name: string): boolean => restores.has(name);

/**
 * The file picked for a field, when there is one.
 * @param name - Field name.
 * @returns The file, or null.
 */
const pickedFile = (name: string): File | null => {
	const control = find(name);
	return control instanceof HTMLInputElement && control.files && control.files.length > 0 ? control.files[0] : null;
};

/**
 * Settles a saved change: its current value becomes the one the page holds.
 * @param change - The change the server accepted.
 */
const commit = (change: Change): void => {
	const control = find(change.name);
	if (!control) return;
	const tenant = rowOf(control)?.querySelector('[data-reset]') != null || control.dataset.global != undefined;
	if (change.action == 'inherit') {
		// The tenant holds nothing now: the field shows and follows the global value.
		inherits.delete(change.name);
		delete control.dataset.own;
		if (isSecret(control)) {
			const stored = control.dataset.globalStored != undefined;
			if (stored) control.dataset.stored = ''; else delete control.dataset.stored;
			control.setAttribute('placeholder', stored ? 'Unchanged' : '');
			const kept = rowOf(control)?.querySelector<HTMLElement>('[data-kept]');
			if (kept) kept.textContent = stored ? 'A value is stored. Leave it empty to keep it.' : 'Not set.';
		} else {
			control.dataset.initial = currentOf(control);
		}
		announce(control);
		return;
	}
	if (change.action == 'value' && tenant) control.dataset.own = '';
	if (change.action == 'value' && isSecret(control)) {
		// Stored now: the field goes back to empty, which keeps it.
		control.value = '';
		control.dataset.stored = '';
		control.setAttribute('placeholder', 'Unchanged');
		const kept = rowOf(control)?.querySelector<HTMLElement>('[data-kept]');
		if (kept) kept.textContent = 'A value is stored. Leave it empty to keep it.';
	} else if (change.action == 'value') {
		control.dataset.initial = currentOf(control);
	} else {
		// The image changed on the server: show it, and empty the picker.
		const preview = document.getElementById(`${change.name}-preview`);
		if (preview instanceof HTMLImageElement) {
			const url = new URL(preview.src, location.href);
			url.searchParams.set('t', String(Date.now()));
			preview.src = url.toString();
		}
		(control as HTMLInputElement).value = '';
		restores.delete(change.name);
	}
	announce(control);
};

/**
 * Refreshes what each row says about itself: edited or not, and for a tenant
 * whether it follows the global value.
 * @param failed - Names of the fields whose last save failed.
 */
const paintRows = (failed: Set<string> = new Set()): void => {
	const root = form();
	if (!root) return;
	const changes = pendingChanges();
	const changed = new Set(changes.map(change => change.name));

	for (const row of root.querySelectorAll<HTMLElement>('[data-field]')) {
		const own = [...row.querySelectorAll<Control>('[data-initial][name]')];
		const dirty = own.some(control => changed.has(control.name));
		const bad = own.some(control => failed.has(control.name));
		const edited = row.querySelector<HTMLElement>('[data-edited]');
		if (edited) {
			edited.hidden = !dirty;
			edited.textContent = bad ? 'Not saved' : 'Edited';
		}
		row.toggleAttribute('data-error', dirty && bad);
		const problem = changes.find(change => change.problem != '' && own.some(control => control.name == change.name))?.problem || '';
		const line = row.querySelector<HTMLElement>('[data-problem]');
		if (line && line.textContent != problem) line.textContent = problem;
		for (const control of own) control.setAttribute('aria-invalid', String(problem != ''));
		const file = own.find(control => control instanceof HTMLInputElement && control.type == 'file');
		const picked = row.querySelector<HTMLElement>('[data-file-name]');
		if (file && picked) picked.textContent = currentOf(file) == '' ? 'No file chosen' : currentOf(file) == 'the default' ? 'The default, once applied' : currentOf(file);

		// Files say inherited or overridden from the image itself (behaviors/settings.ts).
		const tag = row.querySelector<HTMLElement>('[data-inherit]');
		if (!tag || row.dataset.kind == 'file') continue;
		// Its own value unless that is on its way out; a secret isn't on the page to compare, typing one overrides.
		const overridden = own.some(control => (control.dataset.own != undefined && !inheriting(control))
			|| (isSecret(control) ? control.value != '' : control.dataset.global != undefined && !same(control, currentOf(control), control.dataset.global)));
		tag.textContent = overridden ? 'Overridden' : 'Inherited';
		tag.dataset.state = overridden ? 'on' : '';
		const reset = row.querySelector<HTMLElement>('[data-reset]');
		if (reset) reset.hidden = !overridden;
	}
};

export { form, pendingChanges, revert, resetToGlobal, stageRestore, isRestoreStaged, pickedFile, commit, paintRows };
