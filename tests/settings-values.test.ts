import { describe, it, expect } from 'vitest';
import { countLabel, displayValue, needsReload, problemOf, wireValue } from '../src/client/lib/settings-values.js';
import { settingProblem } from '../src/lib/config/validate.js';

describe('wireValue', () => {
	it('a switch goes as a boolean', () => {
		expect(wireValue('checkbox', 'true')).toBe(true);
		expect(wireValue('checkbox', 'false')).toBe(false);
	});
	it('text goes as it was typed', () => {
		expect(wireValue('text', ' 300 ')).toBe(' 300 ');
		expect(wireValue('text', '')).toBe('');
	});
	it('a number in the config stays a number', () => {
		expect(wireValue('text', '300', 'number')).toBe(300);
		expect(wireValue('text', '0', 'number')).toBe(0);
		expect(wireValue('text', '1.5', 'number')).toBe(1.5);
	});
	it('what is not a number is sent as typed', () => {
		expect(wireValue('text', '', 'number')).toBe('');
		expect(wireValue('text', '12abc', 'number')).toBe('12abc');
	});
	it('a list in the config stays a list', () => {
		expect(wireValue('text', 'en,es', 'list')).toEqual(['en', 'es']);
		expect(wireValue('text', ' en , es ,', 'list')).toEqual(['en', 'es']);
		expect(wireValue('text', '', 'list')).toEqual([]);
	});
});

describe('needsReload', () => {
	it('the fields that change the page around the form', () => {
		expect(needsReload('multiTenancy')).toBe(true);
		expect(needsReload('appearance.server.logo.dark')).toBe(true);
		expect(needsReload('server.availableModules.relay.enabled')).toBe(true);
	});
	it('nothing else', () => {
		expect(needsReload('server.host')).toBe(false);
		expect(needsReload('multiTenancyish')).toBe(false);
	});
});

describe('displayValue', () => {
	it('switches read On and Off', () => {
		expect(displayValue('checkbox', 'true', false)).toBe('On');
		expect(displayValue('checkbox', 'false', false)).toBe('Off');
	});
	it('a secret is never printed', () => {
		expect(displayValue('text', 'nsec1secret', true)).not.toContain('nsec1secret');
		expect(displayValue('text', 'nsec1secret', true, true)).not.toContain('nsec1secret');
	});
	it('empty says so, secret or not', () => {
		expect(displayValue('text', '', false)).toBe('empty');
		expect(displayValue('text', '', true)).toBe('empty');
	});
});

describe('problemOf', () => {
	const fine = { valueMissing: false, badInput: false, patternMismatch: false, rangeUnderflow: false };
	it('says what is wrong, or nothing', () => {
		expect(problemOf(fine, '', '')).toBe('');
		expect(problemOf({ ...fine, valueMissing: true }, '', '0')).toBe("This can't be empty");
		// Letters in a number field are missing and bad at once: the useful one goes first.
		expect(problemOf({ ...fine, valueMissing: true, badInput: true }, '', '0')).toBe('This has to be a number');
		expect(problemOf({ ...fine, rangeUnderflow: true }, '', '1')).toBe('The smallest value is 1');
		expect(problemOf({ ...fine, patternMismatch: true }, 'A hex color', '')).toBe('A hex color');
	});
});

describe('settingProblem, on the server', () => {
	it('a number stays a number, also when it comes as text', () => {
		expect(settingProblem('a.b', 60, 30)).toBe('');
		expect(settingProblem('a.b', 60, '30')).toBe('');
		expect(settingProblem('a.b', 60, '')).not.toBe('');
		expect(settingProblem('a.b', 60, 'many')).not.toBe('');
		expect(settingProblem('a.b', 60, null)).not.toBe('');
	});
	it('a switch stays a switch, and the rest is not judged', () => {
		expect(settingProblem('a.b', true, false)).toBe('');
		expect(settingProblem('a.b', true, 'yes')).not.toBe('');
		expect(settingProblem('a.b', 'text', '')).toBe('');
		expect(settingProblem('a.b', undefined, 'x')).toBe('');
	});
	it('the accent is a hex color or nothing', () => {
		expect(settingProblem('appearance.accentColor', '', '#a575ff')).toBe('');
		expect(settingProblem('appearance.accentColor', '', '')).toBe('');
		expect(settingProblem('appearance.accentColor', '', 'red')).not.toBe('');
	});
});

describe('countLabel', () => {
	it('singular and plural', () => {
		expect(countLabel(1)).toBe('1 change');
		expect(countLabel(4)).toBe('4 changes');
	});
});
