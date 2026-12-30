/**
 * The settings form as the page holds it: which fields are followed, which
 * are there, what changed since the page loaded and how a saved change is
 * settled. One row of components/admin/field.ejs is one field, and the row
 * carries what is known about it.
 */
import { failing } from '../../lib/frontend/settings/when.js';
import type { Condition } from '../../lib/frontend/settings/when.js';
import { inWords } from '../../lib/frontend/settings/words.js';
import type { Reads, SettingAsk } from '../../lib/frontend/settings/types.js';
import { displayValue, problemOf, sameValue, wireValue } from './settings-values.js';
import type { Change, FieldKind } from './settings-values.js';

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

interface Field {
	name: string;
	kind: FieldKind;
	row: HTMLElement;
	// More than one for a choice: its radios.
	controls: Control[];
}

// Asked for in the row and applied with the rest: a file back to its default, a domain
// back to the global value, a stored secret removed. By field name.
const restores = new Set<string>();
const inherits = new Set<string>();
const clears = new Set<string>();

const form = (): HTMLFormElement | null => document.querySelector<HTMLFormElement>('[data-settings-form]');

const fieldOf = (row: HTMLElement): Field => ({
	name: row.dataset.field || '',
	kind: (row.dataset.kind || 'text') as FieldKind,
	row,
	controls: [...row.querySelectorAll<Control>('[name]')],
});

const find = (name: string): Field | null => {
	const row = form()?.querySelector<HTMLElement>(`[data-field="${CSS.escape(name)}"]`);
	return row ? fieldOf(row) : null;
};

// Every field that can be edited in this scope.
const fields = (): Field[] => {
	const rows = form()?.querySelectorAll<HTMLElement>('[data-field][data-initial]:not([data-locked])') || [];
	return [...rows].map(fieldOf);
};

const labelOf = (field: Field): string => field.row.querySelector('.nc-set-label')?.textContent?.trim() || field.name;

const read = (field: Field): string => {
	const control = field.controls[0];
	if (field.kind == 'choice') return field.controls.find((item): item is HTMLInputElement => item instanceof HTMLInputElement && item.checked)?.value || '';
	if (!control) return field.row.dataset.initial || '';
	// Off for as long as what it needs is: this is what it goes back to.
	if (field.row.dataset.waiting != undefined) return field.row.dataset.waiting;
	if (control instanceof HTMLInputElement && control.type == 'checkbox') return String(control.checked);
	if (control instanceof HTMLInputElement && control.type == 'file') {
		if (control.files && control.files.length > 0) return control.files[0].name;
		return restores.has(field.name) ? 'the default' : '';
	}
	return control.value;
};

// Whoever listens to the form (the changes bar, a live preview) hears it as if it was typed.
const announce = (field: Field): void => {
	const control = field.controls.find(item => item instanceof HTMLInputElement && item.type == 'radio' && item.checked) || field.controls[0];
	control?.dispatchEvent(new Event('input', { bubbles: true }));
	control?.dispatchEvent(new Event('change', { bubbles: true }));
};

const put = (field: Field, value: string): void => {
	if (field.row.dataset.waiting != undefined) { field.row.dataset.waiting = value; return; }
	for (const control of field.controls) {
		if (control instanceof HTMLInputElement && control.type == 'radio') control.checked = control.value == value;
		else if (control instanceof HTMLInputElement && control.type == 'checkbox') control.checked = value == 'true';
		else control.value = control.type == 'file' ? '' : value;
	}
	restores.delete(field.name);
	clears.delete(field.name);
};

const write = (field: Field, value: string): void => {
	put(field, value);
	announce(field);
};

/**
 * Fills several fields at once, heard as one edit.
 * @param values - Text of each value, by field name. The ones that can't be edited here are left.
 */
const fillFields = (values: { [name: string]: string }): void => {
	const filled = fields().filter(field => field.name in values);
	for (const field of filled) {
		inherits.delete(field.name);
		put(field, values[field.name]);
		// Not heard by the form: only for what is drawn around the control, as the color picker.
		field.controls[0]?.dispatchEvent(new Event('input'));
	}
	if (filled.length > 0) announce(filled[0]);
};

const conditionsOf = (el: HTMLElement): Condition[] => el.dataset.when ? JSON.parse(el.dataset.when) as Condition[] : [];

/**
 * Value of a setting as the page has it now.
 * @param key - Its dotted path.
 * @returns The value as text, "" when there is no such setting.
 */
const valueOf = (key: string): string => {
	const field = find(key);
	return field ? read(field) : '';
};

/**
 * What has to be asked before a change is saved, when it is that value.
 * @param key - Its dotted path.
 */
const askOf = (key: string): SettingAsk | null => {
	const ask = find(key)?.row.dataset.ask;
	const parsed = ask ? JSON.parse(ask) as SettingAsk : null;
	return parsed && parsed.value == valueOf(key) ? parsed : null;
};

/**
 * The setting that keeps a row off the page, when one does.
 * @param row - A `[data-field]` row or a group.
 * @returns Its key, or "" when the row is there.
 */
const hiddenBy = (row: HTMLElement): string => failing(conditionsOf(row), valueOf)?.key || '';

const isSecret = (field: Field): boolean => field.kind == 'password';
const isStored = (field: Field): boolean => field.row.dataset.stored != undefined;
const setFlag = (field: Field, flag: 'own' | 'stored' | 'uploaded', on: boolean): void => {
	if (on) field.row.dataset[flag] = ''; else delete field.row.dataset[flag];
};

// Asked back to global and still showing what global holds: typing something else takes the request back.
const inheriting = (field: Field): boolean => {
	if (!inherits.has(field.name) || field.row.dataset.own == undefined) return false;
	return isSecret(field) ? read(field) == '' : sameValue(field.kind, read(field), field.row.dataset.global || '');
};

const clearing = (field: Field): boolean => clears.has(field.name) && isStored(field) && read(field) == '';

const problemIn = (field: Field): string => {
	const control = field.controls[0];
	if (!control || field.kind == 'choice' || field.kind == 'file') return '';
	const input = control instanceof HTMLInputElement ? control : null;
	return problemOf(control.validity, control.dataset.rule || '', input?.min || '', input?.max || '');
};

// What the review says for a value: the words of the option, not what the config holds.
const wordsFor = (field: Field, value: string): string => {
	if (field.kind == 'choice') {
		const radio = field.controls.find(control => control.value == value);
		return radio?.closest('label')?.querySelector('.nc-choice-face > span:not([aria-hidden])')?.textContent || displayValue(field.kind, value);
	}
	const select = field.controls[0];
	if (select instanceof HTMLSelectElement) return [...select.options].find(option => option.value == value)?.text || displayValue(field.kind, value);
	return displayValue(field.kind, value);
};

const changeIn = (field: Field): Change | null => {
	const { row, kind, name } = field;
	const from = row.dataset.initial || '';
	const to = read(field);
	const section = row.closest<HTMLElement>('[data-section]');
	const change: Change = {
		name, label: labelOf(field),
		section: section?.dataset.section || '', sectionLabel: section?.dataset.title || '',
		action: 'value', from: '', to: '', problem: '', value: '',
	};

	// A secret opens empty, so what it replaces is known only as stored or not. Never printed.
	if (isSecret(field)) {
		change.from = isStored(field) ? 'stored value' : 'empty';
		if (inheriting(field)) return { ...change, action: 'inherit', to: 'the global value' };
		if (clearing(field)) return { ...change, action: 'clear', to: 'removed' };
		return to == '' ? null : { ...change, to: 'new value, hidden', value: to };
	}
	if (kind == 'file') {
		if (to == '') return null;
		return { ...change, action: restores.has(name) ? 'restore' : 'file', from: 'current image', to };
	}
	if (inheriting(field)) return { ...change, action: 'inherit', from: wordsFor(field, from), to: `the global value, ${wordsFor(field, row.dataset.global || '')}` };
	// Letters in a number field read as empty: the browser knows better.
	if (sameValue(kind, from, to) && !field.controls[0]?.validity.badInput) return null;
	return { ...change, from: wordsFor(field, from), to: wordsFor(field, to), problem: problemIn(field), value: wireValue(kind, to, Number(row.dataset.scale) || 1) };
};

/**
 * Everything that differs from what the page loaded with. What a condition
 * keeps off the page doesn't count, but its text stays in the field.
 * @param all - True to count that too: discarding has to undo it.
 * @returns One entry per changed field, in page order.
 */
const pendingChanges = (all: boolean = false): Change[] => {
	return fields().filter(field => all || hiddenBy(field.row) == '').map(changeIn).filter((change): change is Change => change != null);
};

/**
 * Puts a field back to what the page loaded with.
 * @param name - Dotted config path of the field.
 */
const revert = (name: string): void => {
	inherits.delete(name);
	const field = find(name);
	if (field) write(field, field.row.dataset.initial || '');
};

const fieldAt = (el: Element): Field | null => {
	const row = el.closest<HTMLElement>('[data-field]');
	return row && row.dataset.locked == undefined ? fieldOf(row) : null;
};

/**
 * Puts a field back to the value all domains share. A value the domain holds
 * itself is staged to be removed, not saved as a copy.
 * @param el - Anything in the row.
 */
const resetToGlobal = (el: Element): void => {
	const field = fieldAt(el);
	if (!field) return;
	if (field.row.dataset.own != undefined) inherits.add(field.name);
	write(field, field.row.dataset.global || '');
};

/**
 * Stages a file to go back to its default image.
 * @param el - Anything in the row.
 */
const stageRestore = (el: Element): void => {
	const field = fieldAt(el);
	if (!field) return;
	write(field, '');
	restores.add(field.name);
	announce(field);
};

/**
 * Stages a stored secret to be removed.
 * @param el - Anything in the row.
 */
const stageClear = (el: Element): void => {
	const field = fieldAt(el);
	if (!field) return;
	write(field, '');
	clears.add(field.name);
	announce(field);
};

/**
 * The file picked for a field, when there is one.
 * @param name - Field name.
 * @returns The file, or null.
 */
const pickedFile = (name: string): File | null => {
	const control = find(name)?.controls[0];
	return control instanceof HTMLInputElement && control.files && control.files.length > 0 ? control.files[0] : null;
};

const paintSecret = (field: Field): void => {
	const stored = isStored(field);
	const control = field.controls[0];
	control.setAttribute('placeholder', stored ? 'Stored, type to replace it' : control.dataset.placeholder || ' ');
	const kept = field.row.querySelector<HTMLElement>('[data-kept]');
	if (kept) kept.textContent = stored ? 'Stored' : 'Not set';
};

/**
 * Settles a saved change: its current value becomes the one the page holds.
 * @param change - The change the server accepted.
 */
const commit = (change: Change): void => {
	const field = find(change.name);
	if (!field) return;
	const { row } = field;

	if (change.action == 'file' || change.action == 'restore') {
		// The image changed on the server: show it, and empty the picker.
		const preview = row.querySelector('img');
		if (preview) {
			const url = new URL(preview.src, location.href);
			url.searchParams.set('t', String(Date.now()));
			// The same picture is in the header too.
			for (const image of document.querySelectorAll<HTMLImageElement>('img')) {
				if (image != preview && new URL(image.src, location.href).pathname == url.pathname) image.src = `${url.pathname}?t=${Date.now()}`;
			}
			preview.src = url.toString();
		}
		setFlag(field, 'uploaded', change.action == 'file');
		write(field, '');
		return;
	}

	// Going back to global leaves the domain with nothing of its own.
	inherits.delete(change.name);
	setFlag(field, 'own', change.action == 'value' && row.dataset.inheritable != undefined);
	if (!isSecret(field)) {
		row.dataset.initial = read(field);
		announce(field);
		return;
	}
	// The field goes back to empty, which keeps what is stored now.
	setFlag(field, 'stored', change.action == 'value' || (change.action == 'inherit' && row.dataset.globalStored != undefined));
	write(field, '');
	paintSecret(field);
};

const setText = (el: HTMLElement | null, text: string): void => { if (el && el.textContent != text) el.textContent = text; };

// What each snippet becomes, from the list of the Pages section.
const snippets = (): { [path: string]: string } => JSON.parse(form()?.querySelector<HTMLElement>('[data-snippets]')?.dataset.snippets || '{}');

// A switch that can't be used while another one is off.
const holdBack = (field: Field, wait: boolean): void => {
	const { row, controls: [control] } = field;
	if (!(control instanceof HTMLInputElement) || wait == (row.dataset.waiting != undefined)) return;
	const value = read(field);
	if (wait) row.dataset.waiting = value; else delete row.dataset.waiting;
	control.checked = !wait && value == 'true';
	control.disabled = wait;
};

const paintRow = (field: Field, change: Change | undefined, failed: boolean, values: { [path: string]: string }): void => {
	const { row } = field;
	if (row.dataset.reads) setText(row.querySelector<HTMLElement>('[data-words]'), inWords(row.dataset.reads as Reads, read(field), values));
	const edited = row.querySelector<HTMLElement>('[data-edited]');
	if (edited) {
		edited.hidden = !change;
		setText(edited, failed ? 'Not saved' : 'Edited');
	}
	row.toggleAttribute('data-error', change != undefined && failed);
	const problem = change?.problem || '';
	setText(row.querySelector<HTMLElement>('[data-problem]'), problem);
	for (const control of field.controls) control.setAttribute('aria-invalid', String(problem != ''));

	if (field.kind == 'file') {
		const to = read(field);
		const uploaded = row.dataset.uploaded != undefined;
		const back = row.dataset.inheritable != undefined ? 'The global one, once applied' : 'The default, once applied';
		const said = row.querySelector<HTMLElement>('[data-file-name]');
		setText(said, to == '' ? (uploaded ? 'Your image' : said?.dataset.nothing || '') : restores.has(field.name) ? back : to);
		const restore = row.querySelector<HTMLElement>('[data-file-restore]');
		if (restore) restore.hidden = !uploaded || restores.has(field.name);
	}
	if (isSecret(field)) {
		const clear = row.querySelector<HTMLElement>('[data-clear]');
		if (clear) clear.hidden = !isStored(field) || clearing(field) || read(field) != '';
	}

	// A file says it from the image itself (behaviors/settings.ts).
	const tag = row.querySelector<HTMLElement>('[data-inherit]');
	if (!tag || field.kind == 'file') return;
	// Its own value unless that is on its way out; a secret isn't on the page to compare, typing one overrides.
	const overridden = (row.dataset.own != undefined && !inheriting(field))
		|| (isSecret(field) ? read(field) != '' : !sameValue(field.kind, read(field), row.dataset.global || ''));
	setText(tag, overridden ? 'Own value' : 'Global value');
	tag.dataset.state = overridden ? 'on' : '';
	const reset = row.querySelector<HTMLElement>('[data-reset]');
	if (reset) reset.hidden = !overridden;
};

/**
 * Refreshes what the page says about itself: which rows are there, which are
 * edited and, for a domain, which follow the global value.
 * @param failed - Names of the fields whose last save failed.
 * @returns The pending changes.
 */
const paint = (failed: Set<string> = new Set()): Change[] => {
	for (const el of form()?.querySelectorAll<HTMLElement>('[data-when]') || []) {
		const hidden = hiddenBy(el) != '';
		if (el.hidden != hidden) el.hidden = hidden;
	}
	for (const field of fields()) if (field.row.dataset.needs) holdBack(field, valueOf(field.row.dataset.needs) != 'true');
	const changes = pendingChanges();
	const values = snippets();
	for (const field of fields()) paintRow(field, changes.find(change => change.name == field.name), failed.has(field.name), values);
	return changes;
};

export { askOf, form, find, labelOf, valueOf, fillFields, hiddenBy, pendingChanges, revert, resetToGlobal, stageRestore, stageClear, pickedFile, commit, paint };
export type { Field };
