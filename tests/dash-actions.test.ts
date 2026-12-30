import { afterEach, describe, expect, it, vi } from 'vitest';
import { actionsFor, finishedReports, named } from '../src/client/islands/dashboard/actions.js';
import { refusal } from '../src/client/lib/dash-api.js';

// What the actions of the dashboard send and what they leave for the next try. fetch is a stand-in.

type Sent = { url: string; body: Record<string, unknown> };

const answering = (refuse: (sent: Sent) => boolean = () => false, get: unknown = {}): Sent[] => {
	const sent: Sent[] = [];
	vi.stubGlobal('fetch', async (url: string, options: RequestInit = {}) => {
		if (options.method != 'POST') return new Response(JSON.stringify(get));
		const one = { url: String(url), body: JSON.parse(String(options.body)) };
		sent.push(one);
		return refuse(one) ? new Response(JSON.stringify({ status: 'error', message: 'refused' }), { status: 500 }) : new Response(JSON.stringify({ status: 'success', processed: 1 }));
	});
	return sent;
};
const action = (key: string) => actionsFor([key])[0];
const files = { id: 'filesData', object: 'file' };
const reports = { id: 'reportsData', object: 'report' };
const given = { input: '', category: 'OTHER' };

afterEach(() => vi.unstubAllGlobals());

describe('an action on several rows', () => {
	it('hands back only the rows it could not do', async () => {
		answering(sent => sent.body.id == 2);
		const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
		const outcome = await action('remove').run(rows, files, given);
		expect(outcome.ok).toBe(false);
		expect(outcome.left).toEqual([{ id: 2 }]);
		expect(outcome.message).toBe('1 of 3 not deleted: refused');
	});
	it('turning off asks only when there is more than one', () => {
		expect(action('disable').ask?.([{ id: 1 }], files)).toBeNull();
		expect(action('disable').ask?.([{ id: 1 }, { id: 2 }], files)?.body).toContain('5 minutes');
	});
	it('checking several is one request, and hands back the ones left', async () => {
		const sent = answering();
		const users = { id: 'registeredData', object: 'user' };
		expect(await action('check').run([{ id: 1 }, { id: 2 }], users, given)).toEqual({ ok: true, message: '2 users marked as checked.' });
		expect(sent).toEqual([{ url: '/api/v2/admin/bulkmoderate', body: { table: 'registeredData', ids: [1, 2], field: 'checked', value: '1', reason: '', category: '' } }]);
		answering(() => true);
		expect((await action('uncheck').run([{ id: 1 }], users, given)).left).toEqual([{ id: 1 }]);
	});
	it('a long name fits the title of the question', () => {
		expect(named([{ filename: 'a'.repeat(64) + '.png' }], files).length).toBeLessThan(40);
	});
});

describe('reports', () => {
	const two = (hash: string, more: object = {}) => ({ id: 9, blob_hash: hash, blob_id: hash, blobs_open: 2, blob_banned: 0, ...more });
	it('stay open while one of their files is still up', () => {
		expect(finishedReports([two('aa')])).toEqual([]);
		expect(finishedReports([two('aa'), two('bb')])).toEqual([9]);
		expect(finishedReports([two('aa'), two('cc', { blob_banned: 1 })])).toEqual([]);
		expect(finishedReports([two('aa', { blobs_open: 1 })])).toEqual([9]);
		expect(finishedReports([two('aa', { blobs_open: 0, blob_banned: 1 })])).toEqual([9]);
	});
	it('accepting bans the file picked and closes what is finished', async () => {
		const sent = answering();
		const outcome = await action('accept').run([two('aa')], reports, given);
		expect(sent.map(one => one.url)).toEqual(['/api/v2/admin/ban']);
		expect(outcome.message).toContain('1 report left open');
	});
	it('does not close a report whose file could not be banned', async () => {
		const sent = answering(one => one.url.endsWith('/ban'));
		const outcome = await action('accept').run([two('aa', { blobs_open: 1 })], reports, given);
		expect(outcome.ok).toBe(false);
		expect(sent.length).toBe(1);
	});
	it('dismissing sends one request per report', async () => {
		const sent = answering();
		await action('dismiss').run([two('aa'), two('bb')], reports, given);
		expect(sent.length).toBe(1);
	});
});

describe('connections and notices', () => {
	it('bans the address in the ips table, not the one that looks like it', async () => {
		const sent = answering(undefined, { rows: [{ id: 1, ip: '10.0.0.10' }, { id: 2, ip: '10.0.0.1' }] });
		const outcome = await action('banip').run([{ ip: '10.0.0.1' }, { ip: '10.0.0.1' }], { id: 'x', object: 'connection' }, given);
		expect(outcome.ok).toBe(true);
		expect(sent).toEqual([{ url: '/api/v2/admin/ban', body: { id: 2, table: 'ipsData', reason: '', category: 'OTHER' } }]);
	});
	it('only sends again a notice that failed or waits', () => {
		expect(action('resend').blocked?.([{ status: 'failed' }, { status: 'pending' }])).toBe('');
		expect(action('resend').blocked?.([{ status: 'failed' }, { status: 'sent' }])).not.toBe('');
		expect(action('resend').blocked?.([{ status: null }])).not.toBe('');
	});
});

describe('refusal', () => {
	it('tells a lost session from a server that is down', () => {
		expect(refusal(401, 'whatever')).toContain('Log in again');
		expect(refusal(503)).toContain('restarting');
		expect(refusal(403, 'Your IP is banned')).toBe('Your IP is banned');
		expect(refusal(500)).toContain('500');
	});
});
