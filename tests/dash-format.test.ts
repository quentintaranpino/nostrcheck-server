import { describe, it, expect } from 'vitest';
import { auditWord, bucketSeries, clip, countOf, fieldLabel, flagWord, inSentence, lastOffset, moduleDataUrl, plural, rowKey, rowsToCsv, shorten, toUtc, unixToLocal } from '../src/client/lib/dash-format.js';
import { sizeText } from '../src/lib/frontend/size.js';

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

describe('rows', () => {
	it('a report that names two files is two rows', () => {
		expect(rowKey({ id: 9, blob_hash: 'aa' }, 0)).not.toBe(rowKey({ id: 9, blob_hash: 'bb' }, 1));
		expect(rowKey({ id: 9 }, 3)).toBe('9');
	});
	it('a connection is told by its address, not by its place', () => {
		expect(rowKey({ ip: '198.51.100.7' }, 0)).toBe(rowKey({ ip: '198.51.100.7' }, 5));
		expect(rowKey({}, 2)).toBe('row-2');
	});
	it('the last page', () => {
		expect(lastOffset(829, 25)).toBe(825);
		expect(lastOffset(50, 25)).toBe(25);
		expect(lastOffset(0, 25)).toBe(0);
	});
	it('titles and fields in words', () => {
		expect(inSentence('IP addresses')).toBe('IP addresses');
		expect(inSentence('Audit log')).toBe('audit log');
		expect(fieldLabel('blob_active')).toBe('Blob active');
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
		expect(sizeText(812)).toBe('812 B');
		expect(sizeText(20000)).toBe('20 KB');
		expect(sizeText(5 * 1024 * 1024)).toBe('5 MB');
		expect([1048063, 1048575, 1073741800].map(sizeText)).toEqual(['1023 KB', '1 MB', '1 GB']);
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
		const series = bucketSeries('month', [{ bucket: '2026-12', count: 4 }, { bucket: '2026-10', count: '7' }, { bucket: '2020-01', count: 99 }], now, 3);
		expect(series).toEqual([{ label: 'Oct 26', count: 7 }, { label: 'Nov 26', count: 0 }, { label: 'Dec 26', count: 4 }]);
	});
	it('years', () => {
		expect(bucketSeries('year', [{ bucket: '2025', count: 2 }], now, 2)).toEqual([{ label: '2025', count: 2 }, { label: '2026', count: 0 }]);
	});
	it('weeks', () => {
		const series = bucketSeries('week', [{ bucket: '2026-50', count: 3 }, { bucket: '2026-49', count: 1 }], now, 2);
		expect(series).toEqual([{ label: 'Nov 30', count: 1 }, { label: 'Dec 7', count: 3 }]);
	});
	it('weeks over a new year, with a week 53', () => {
		const series = bucketSeries('week', [{ bucket: '2027-01', count: 5 }, { bucket: '2026-53', count: 3 }, { bucket: '2026-52', count: 1 }], new Date(2027, 0, 5), 3);
		expect(series.map(point => point.count)).toEqual([1, 3, 5]);
	});
	it('days, the last one being today', () => {
		const series = bucketSeries('day', [{ bucket: '2026-12-01', count: 2 }, { bucket: '2026-11-30', count: '4' }], new Date(2026, 11, 1));
		expect(series).toHaveLength(30);
		expect(series.slice(-3)).toEqual([{ label: 'Nov 29', count: 0 }, { label: 'Nov 30', count: 4 }, { label: 'Dec 1', count: 2 }]);
	});
});
