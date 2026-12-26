import { describe, it, expect } from 'vitest';
import { nextReport } from '../src/client/lib/next-report.js';

const report = (id: number, state = 'todo', blob_id: number | null = id) => ({ id, blob_hash: `h${id}`, blob_id, state });
const page = [report(9), report(8), report(7), report(6)];

describe('the next report', () => {
	it('is the one under it, also when the one handled left the table', () => {
		expect(nextReport(page[1], page, [page[0], page[2], page[3]], page, new Set())?.id).toBe(7);
	});
	it('leaves out what was handled, what is gone and what was seen', () => {
		const now = [page[0], report(8, 'dismissed'), report(7, 'gone', null), page[3]];
		expect(nextReport(page[0], page, now, [], new Set())?.id).toBe(6);
		expect(nextReport(page[0], page, now, [], new Set(['6']))).toBeNull();
	});
	it('is about another file: the reports of one are looked at together', () => {
		const twice = [report(9), report(8, 'todo', 9), report(7)];
		expect(nextReport(twice[0], twice, twice, [], new Set())?.id).toBe(7);
	});
	it('goes on with what came up from below, then with the rest that waits', () => {
		expect(nextReport(page[3], page, [...page.slice(0, 3), report(5)], [], new Set())?.id).toBe(5);
		expect(nextReport(page[3], page, page.slice(0, 3), [report(9), report(3)], new Set(['9']))?.id).toBe(3);
	});
});
