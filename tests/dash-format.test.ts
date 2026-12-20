import { describe, it, expect } from 'vitest';
import { auditWord, bucketSeries, bytes, clip, countOf, flagWord, moduleDataUrl, plural, rowsToCsv, shorten, toUtc, unixToLocal } from '../src/client/lib/dash-format.js';

describe('moduleDataUrl', () => {
	const query = { offset: 50, limit: 25, sort: '', order: 'desc' as const, search: '', filters: {} };
	it('asks for a page', () => {
		expect(moduleDataUrl('media', query)).toBe('/api/v2/admin/moduledata?module=media&offset=50&limit=25');
	});
	it('sends the order only with a column', () => {
		expect(moduleDataUrl('media', { ...query, sort: 'date', order: 'asc' })).toContain('&sort=date&order=asc');
	});
	it('sends the filters that are set, as one JSON object', () => {
		const url = new URL(moduleDataUrl('media', { ...query, search: 'a b', filters: { checked: '!1', banned: '' } }), 'http://x');
		expect(url.searchParams.get('search')).toBe('a b');
		expect(JSON.parse(url.searchParams.get('filter') || '')).toEqual({ checked: '!1' });
	});
});

describe('cells', () => {
	it('a long key loses its middle', () => {
		expect(shorten('89e14be49ed0073da83b678279cd29ba5ad86cf000b6a3d1a4c3dc4aa4fdd02c')).toBe('89e14be4…a4fdd02c');
		expect(shorten('short')).toBe('short');
	});
	it('a long text is cut', () => {
		expect(clip('abcdef', 3)).toBe('abc…');
		expect(clip('abc', 3)).toBe('abc');
	});
	it('a flag reads as a word', () => {
		expect(flagWord(1)).toBe('yes');
		expect(flagWord('0')).toBe('no');
		expect(flagWord(2)).toBe('running');
		expect(flagWord(null)).toBe('');
	});
	it('sizes', () => {
		expect(bytes(812)).toBe('812 B');
		expect(bytes(20000)).toBe('19.5 KB');
		expect(bytes(5 * 1024 * 1024)).toBe('5.0 MB');
	});
	it('dates', () => {
		expect(toUtc('2026-12-07T09:41:03.123Z')).toBe('2026-12-07 09:41:03');
		expect(toUtc('2026-12-07T09:41:03.123Z', true)).toBe('2026-12-07 09:41:03.123');
		expect(toUtc('not a date')).toBe('not a date');
		expect(unixToLocal(0)).toBe('');
		expect(unixToLocal(1796636463)).toMatch(/^2026-12-0\d \d\d:\d\d$/);
	});
});

describe('auditWord', () => {
	it('translates the columns it knows', () => {
		expect(auditWord('classified', '2')).toBe('moderating');
		expect(auditWord('visibility_changed', 0)).toBe('hidden');
	});
	it('leaves the rest as stored', () => {
		expect(auditWord('classified', '3')).toBe('3');
		expect(auditWord('banned', 'banned')).toBe('banned');
		expect(auditWord('uploaded', '')).toBe('');
	});
});

describe('rowsToCsv', () => {
	it('quotes what needs it and defuses formulas', () => {
		const csv = rowsToCsv(['id', 'comments'], [{ id: 1, comments: 'a, "b"' }, { id: 2, comments: '=SUM(A1)' }, { id: 3, comments: null }]);
		expect(csv.split('\r\n')).toEqual(['id,comments', '1,"a, ""b"""', "2,'=SUM(A1)", '3,']);
	});
});

describe('counts', () => {
	it('plurals of the nouns the tables use', () => {
		expect(plural('user')).toBe('users');
		expect(plural('ip address')).toBe('ip addresses');
		expect(plural('audit entry')).toBe('audit entries');
		expect(countOf(1, 'file')).toBe('1 file');
		expect(countOf(123852, 'file')).toBe('123,852 files');
	});
});

describe('bucketSeries', () => {
	const now = new Date(2026, 11, 7);
	it('months end in the current one and keep the empty ones', () => {
		const series = bucketSeries('month', [{ bucket: '2026-12', count: 4 }, { bucket: '2026-10', count: '7' }, { bucket: '2020-01', count: 99 }], 3, now);
		expect(series).toEqual([{ label: 'Oct 26', count: 7 }, { label: 'Nov 26', count: 0 }, { label: 'Dec 26', count: 4 }]);
	});
	it('years', () => {
		expect(bucketSeries('year', [{ bucket: '2025', count: 2 }], 2, now)).toEqual([{ label: '2025', count: 2 }, { label: '2026', count: 0 }]);
	});
	it('weeks', () => {
		const series = bucketSeries('week', [{ bucket: '2026-50', count: 3 }, { bucket: '2026-49', count: 1 }], 2, now);
		expect(series.map(point => point.count)).toEqual([1, 3]);
	});
});
