import { describe, it, expect } from 'vitest';
import { countLabel, displayValue, needsReload, stopValue, wireValue } from '../src/client/lib/settings-values.js';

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

describe('stopValue', () => {
	it('two decimals and a percent sign, inside 0 to 100', () => {
		expect(stopValue(55)).toBe('55.00%');
		expect(stopValue(-3)).toBe('0.00%');
		expect(stopValue(140)).toBe('100.00%');
	});
});

describe('countLabel', () => {
	it('singular and plural', () => {
		expect(countLabel(1)).toBe('1 change');
		expect(countLabel(4)).toBe('4 changes');
	});
});
