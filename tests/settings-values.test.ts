import { describe, it, expect } from 'vitest';
import { fullHex, hexToHsv, hsvToHex } from '../src/client/lib/color.js';
import { bySection, countLabel, displayValue, needsReload, problemOf, sameValue, saveOrder, wireValue } from '../src/client/lib/settings-values.js';
import type { Change } from '../src/client/lib/settings-values.js';

describe('wireValue', () => {
	it('a switch goes as a boolean', () => {
		expect(wireValue('checkbox', 'true')).toBe(true);
		expect(wireValue('checkbox', 'false')).toBe(false);
	});
	it('text goes as it was typed', () => {
		expect(wireValue('text', ' 300 ')).toBe(' 300 ');
		expect(wireValue('text', '')).toBe('');
	});
	it('a number goes as a number, and what is not one as typed', () => {
		expect(wireValue('number', '300')).toBe(300);
		expect(wireValue('number', '0')).toBe(0);
		expect(wireValue('number', '1.5')).toBe(1.5);
		expect(wireValue('number', '')).toBe('');
		expect(wireValue('number', '12abc')).toBe('12abc');
	});
	it('a list goes as a list', () => {
		expect(wireValue('list', ' en , es ,')).toEqual(['en', 'es']);
		expect(wireValue('list', '')).toEqual([]);
	});
});

describe('sameValue', () => {
	it('the same colour or list written another way is not a change', () => {
		expect(sameValue('color', '#FF66B2', 'ff66b2')).toBe(true);
		expect(sameValue('color', '#ff66b2', '')).toBe(false);
		expect(sameValue('list', 'en, es', 'en,es')).toBe(true);
		expect(sameValue('list', 'en, es', 'es, en')).toBe(false);
		expect(sameValue('text', 'a', 'A')).toBe(false);
	});
});

describe('needsReload', () => {
	it('the fields that change the page around the form, and nothing else', () => {
		expect(needsReload('multiTenancy')).toBe(true);
		expect(needsReload('appearance.server.logo.dark')).toBe(true);
		expect(needsReload('appearance.corners')).toBe(true);
		expect(needsReload('appearance.pages.home.title')).toBe(false);
		expect(needsReload('server.availableModules.relay.enabled')).toBe(true);
		expect(needsReload('server.host')).toBe(false);
		expect(needsReload('multiTenancyish')).toBe(false);
	});
});

describe('saveOrder', () => {
	it('what can cut the access goes last, the rest as it came', () => {
		const names = ['server.availableModules.frontend.enabled', 'autoLogin', 'server.host', 'relay.contact'].map(name => ({ name }));
		expect(saveOrder(names).map(change => change.name)).toEqual(['server.host', 'relay.contact', 'autoLogin', 'server.availableModules.frontend.enabled']);
	});
});

describe('bySection', () => {
	it('groups in the order of the page', () => {
		const change = (name: string, section: string): Change => ({ name, section, label: name, sectionLabel: section, action: 'value', from: '', to: '', problem: '', value: '' });
		const groups = bySection([change('a', 'relay'), change('b', 'relay'), change('c', 'payments')]);
		expect(groups.map(group => [group.slug, group.changes.length])).toEqual([['relay', 2], ['payments', 1]]);
	});
});

describe('displayValue', () => {
	it('switches read On and Off, and empty says so', () => {
		expect(displayValue('checkbox', 'true')).toBe('On');
		expect(displayValue('checkbox', 'false')).toBe('Off');
		expect(displayValue('text', '')).toBe('empty');
	});
});

describe('problemOf', () => {
	const fine = { valueMissing: false, badInput: false, patternMismatch: false, rangeUnderflow: false, rangeOverflow: false };
	it('says what is wrong, or nothing', () => {
		expect(problemOf(fine, '', '', '')).toBe('');
		expect(problemOf({ ...fine, valueMissing: true }, '', '0', '')).toBe("This can't be empty");
		// Letters in a number field are missing and bad at once: the useful one goes first.
		expect(problemOf({ ...fine, valueMissing: true, badInput: true }, '', '0', '')).toBe('This has to be a number');
		expect(problemOf({ ...fine, rangeUnderflow: true }, '', '1', '')).toBe('The smallest value is 1');
		expect(problemOf({ ...fine, rangeOverflow: true }, '', '0', '0.5')).toBe('The largest value is 0.5');
		expect(problemOf({ ...fine, patternMismatch: true }, 'A hex color', '', '')).toBe('A hex color');
	});
});

describe('countLabel', () => {
	it('singular and plural', () => {
		expect(countLabel(1)).toBe('1 change');
		expect(countLabel(4)).toBe('4 changes');
	});
});

describe('the colours of the picker', () => {
	it('reads what is typed', () => {
		expect(fullHex(' A7f ')).toBe('#aa77ff');
		expect(fullHex('#A575FF')).toBe('#a575ff');
		expect(fullHex('red')).toBe('');
		expect(fullHex('')).toBe('');
	});
	it('goes to hue, saturation and brightness and back', () => {
		for (const hex of ['#a575ff', '#000000', '#ffffff', '#808080', '#ff0000', '#00ff00', '#0000ff', '#12ab9f', '#fe0102']) expect(hsvToHex(hexToHsv(hex))).toBe(hex);
		expect(hsvToHex({ h: 360, s: 1, v: 1 })).toBe('#ff0000');
	});
});
