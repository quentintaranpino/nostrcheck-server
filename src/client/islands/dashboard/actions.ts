/**
 * What can be done to the rows of a dashboard table: the label of each
 * action, how many rows it takes, what it asks before running and the
 * request it makes. Same endpoints and bodies as the page this replaces.
 */
import { getJson, postJson } from '../../lib/dash-api.js';
import { settingsFetch } from '../../lib/settings-confirm.js';
import type { Answer } from '../../lib/dash-api.js';
import { countOf, moduleDataUrl, shorten, text } from '../../lib/dash-format.js';
import type { Row } from '../../lib/dash-format.js';

type Needs = 'none' | 'one' | 'some';

interface TableInfo {
	id: string;
	object: string;
}

// What a dialog asks before an action runs.
interface Ask {
	title: string;
	body: string;
	note?: string;
	confirm: string;
	danger?: boolean;
	// A ban: the category is picked from the closed set.
	categories?: boolean;
	input?: { label: string; placeholder: string; value: string; required: boolean; numeric?: boolean };
}

interface Given {
	input: string;
	category: string;
}

interface Outcome {
	ok: boolean;
	message: string;
	// The rows it was not done to, for the next try.
	left?: Row[];
}

interface ActionSpec {
	key: string;
	label: string;
	needs: Needs;
	danger?: boolean;
	// Stays in sight on a phone, where the rest go in a menu.
	main?: boolean;
	// Why the selection can't take it, "" when it can.
	blocked?: (rows: Row[]) => string;
	// null: this selection needs no question.
	ask?: (rows: Row[], table: TableInfo) => Ask | null;
	run: (rows: Row[], table: TableInfo, given: Given) => Promise<Outcome>;
	// What was done, for the line under the toolbar: "disabled", "banned".
	done: string;
}

const API = '/api/v2/admin';

const named = (rows: Row[], table: TableInfo): string => {
	if (rows.length != 1) return countOf(rows.length, table.object);
	const row = rows[0];
	const name = text(row.username || row.filename || row.domain || row.ip || row.code || row.id);
	return `${table.object} ${name.length > 40 ? shorten(name, 10, 10) : name}`;
};

// One request per row, in order, the way the old page did it.
const each = async (rows: Row[], table: TableInfo, done: string, send: (row: Row) => Promise<Answer>): Promise<Outcome> => {
	const left: Row[] = [];
	let reason = '';
	for (const row of rows) {
		const answer = await send(row);
		if (answer.ok) continue;
		left.push(row);
		if (reason == '') reason = answer.message;
	}
	if (left.length == 0) return { ok: true, message: `${countOf(rows.length, table.object)} ${done}.` };
	return { ok: false, message: rows.length == 1 ? `Not ${done}: ${reason}` : `${left.length} of ${rows.length} not ${done}: ${reason}`, left };
};

// Turning something on or off is one click for one row; for several it asks, so a slip on "select all" costs nothing.
const setField = (field: string, value: number, done: string, label: string, key: string, note: string = ''): ActionSpec => ({
	key, label, needs: 'some', done, main: key == 'disable',
	ask: (rows, table) => rows.length < 2 ? null : { title: `${label} ${named(rows, table)}`, body: note != '' ? note : `They are ${done}.`, confirm: label },
	run: async (rows, table) => {
		const outcome = await each(rows, table, done, row => postJson(`${API}/updaterecord/`, { table: table.id, field, value, id: row.id }));
		return outcome.ok && note != '' ? { ...outcome, message: `${outcome.message} ${note}` } : outcome;
	},
});

// Being checked changes nothing for whoever it is, so it never asks. One request for all of them, as in Check files.
const setChecked = (value: number, done: string, label: string, key: string): ActionSpec => ({
	key, label, needs: 'some', done, main: value == 1,
	run: async (rows, table) => {
		const answer = await postJson(`${API}/bulkmoderate`, { table: table.id, ids: rows.map(row => row.id), field: 'checked', value: String(value), reason: '', category: '' });
		const failed = answer.ok ? (answer.data.failed as number[] | undefined) || [] : rows.map(row => row.id);
		const left = rows.filter(row => failed.includes(row.id as number));
		if (left.length == 0) return { ok: true, message: `${countOf(rows.length, table.object)} ${done}.` };
		return { ok: false, message: `${left.length} of ${rows.length} not ${done}${answer.ok ? '' : `: ${answer.message}`}`, left };
	},
});

const hasBlob = (rows: Row[]): string => rows.every(row => !!row.blob_id) ? '' : 'A selected report is about a file this server does not host';

/** What was reported is only nudity: the answer is the NSFW mark, not a ban. */
const isNudityReport = (row: Row): boolean => text(row.report_type_extra).replace(/[[\]"]/g, '') == 'nudity';

/** What a report says, in a line. */
const reportWords = (row: Row): string => {
	const type = text(row.report_type_extra).replace(/[[\]"]/g, '').replace(/,/g, ', ');
	const said = text(row.content).trim();
	return `Reported${type != '' ? ` as ${type}` : ''}${said != '' ? `: “${said}”` : '.'}`;
};

const closeReport = (id: unknown): Promise<Answer> => postJson(`${API}/updaterecord/`, { table: 'eventsData', field: 'checked', value: 1, id });

/**
 * Which reports are finished once these rows are accepted. A report that names
 * several files is a row for each, and stays open while one of them is still up.
 * @param accepted - The rows whose file was banned.
 * @returns The ids of the reports to close.
 */
const finishedReports = (accepted: Row[]): unknown[] => {
	const ids = [...new Set(accepted.map(row => row.id))];
	return ids.filter(id => {
		const rows = accepted.filter(row => row.id == id);
		const banned = new Set(rows.filter(row => Number(row.blob_banned) != 1).map(row => text(row.blob_hash))).size;
		return banned >= Number(rows[0].blobs_open || 0);
	});
};

const ACTIONS: ActionSpec[] = [
	setChecked(1, 'marked as checked', 'Mark checked', 'check'),
	setChecked(0, 'marked as not checked', 'Mark not checked', 'uncheck'),
	setField('active', 1, 'enabled', 'Enable', 'enable'),
	setField('active', 0, 'disabled', 'Disable', 'disable', 'It can take up to 5 minutes to apply everywhere.'),
	setField('visibility', 1, 'shown in the gallery', 'Show', 'show'),
	setField('visibility', 0, 'hidden from the gallery', 'Hide', 'hide'),
	{
		key: 'admin', label: 'Admin on/off', needs: 'one', done: 'updated',
		ask: (rows, table) => Number(rows[0].allowed) == 1
			? { title: 'Remove admin rights', body: `The ${named(rows, table)} will no longer open the dashboard or the settings.`, confirm: 'Remove admin rights' }
			: { title: 'Make admin', body: `The ${named(rows, table)} will be able to open the dashboard and change every setting.`, confirm: 'Make admin' },
		run: (rows, table) => each(rows, table, 'updated', row => postJson(`${API}/updaterecord/`, { table: table.id, field: 'allowed', value: Number(row.allowed) == 1 ? 0 : 1, id: row.id }, settingsFetch)),
	},
	{
		key: 'password', label: 'Reset password', needs: 'one', done: 'sent a new password',
		ask: (rows, table) => ({ title: 'Reset password', body: `A new password is generated for the ${named(rows, table)} and sent to them in a Nostr DM. The current one stops working.`, confirm: 'Send a new password' }),
		run: (rows, table) => each(rows, table, 'sent a new password', row => postJson(`${API}/resetpassword/`, { pubkey: row.hex, domain: row.domain })),
	},
	{
		key: 'pay', label: 'Mark as paid', needs: 'one', done: 'marked as paid',
		ask: (rows, table) => ({ title: 'Mark as paid', body: `The invoice of the ${named(rows, table)} (${text(rows[0].satoshi || 0)} sats) is marked as paid, charged to the server's expenses account.`, confirm: 'Mark as paid' }),
		run: (rows, table) => each(rows, table, 'marked as paid', row => postJson('/api/v2/payments/paytransaction/', { transactionid: row.transactionid || row.id, satoshi: row.satoshi })),
	},
	{
		key: 'balance', label: 'Add balance', needs: 'one', done: 'credited',
		ask: (rows, table) => ({ title: 'Add balance', body: `Sats are added to the balance of the ${named(rows, table)}.`, confirm: 'Add balance', input: { label: 'Amount in sats', placeholder: '100', value: '100', required: true, numeric: true } }),
		run: (rows, table, given) => each(rows, table, 'credited', row => postJson('/api/v2/payments/addbalance/', { id: row.id, amount: Number(given.input) })),
	},
	{
		key: 'moderate', label: 'Send to classifier', needs: 'some', done: 'sent to the classifier',
		run: (rows, table) => each(rows, table, 'sent to the classifier', row => postJson(`${API}/moderaterecord/`, { id: row.id, filename: row.filename, table: table.id })),
	},
	{
		key: 'ban', label: 'Ban', needs: 'some', danger: true, main: true, done: 'banned',
		ask: (rows, table) => ({ title: `Ban ${named(rows, table)}`, body: 'A ban takes the record out of service. Banning a file as CSAM or SERVICE_ABUSE also bans whoever uploaded it.', confirm: 'Ban', danger: true, categories: true, input: { label: 'Comment', placeholder: '', value: '', required: false } }),
		run: (rows, table, given) => each(rows, table, 'banned', row => postJson(`${API}/ban`, { id: row.id, table: table.id, reason: given.input.trim(), category: given.category })),
	},
	{
		key: 'remove', label: 'Delete', needs: 'some', danger: true, done: 'deleted',
		ask: (rows, table) => ({ title: `Delete ${named(rows, table)}`, body: 'The record is removed from the database.', note: 'This cannot be undone.', confirm: 'Delete', danger: true }),
		run: (rows, table) => each(rows, table, 'deleted', row => postJson(`${API}/deleterecord/`, { table: table.id, id: Number(row.id) || row.id })),
	},

	{
		key: 'removeinvoice', label: 'Delete', needs: 'some', danger: true, done: 'deleted',
		blocked: rows => rows.some(row => Number(row.paid) == 1) ? 'What is paid stays, it is the accounts of the server' : '',
		ask: (rows, table) => ({ title: `Delete ${named(rows, table)}`, body: 'Only invoices that expired without being paid can go. The wallet is asked first.', note: 'This cannot be undone.', confirm: 'Delete', danger: true }),
		run: (rows, table) => each(rows, table, 'deleted', row => postJson(`${API}/deleterecord/`, { table: table.id, id: Number(row.id) })),
	},

	// A client on the relay has no record of its own: the ban goes to its address in the ips table.
	{
		key: 'banip', label: 'Ban IP', needs: 'some', danger: true, main: true, done: 'banned',
		ask: rows => ({ title: rows.length == 1 ? `Ban IP ${text(rows[0].ip)}` : `Ban the IPs of ${rows.length} connections`, body: 'The server stops answering that address. To lift it, go to Banned.', confirm: 'Ban', danger: true, categories: true, input: { label: 'Comment', placeholder: '', value: '', required: false } }),
		run: async (rows, table, given) => {
			const clients = rows.filter((row, index) => rows.findIndex(other => other.ip == row.ip) == index);
			return each(clients, { ...table, object: 'IP address' }, 'banned', async row => {
				try {
					const found = await getJson<{ rows?: Row[] }>(moduleDataUrl('ips', { offset: 0, limit: 100, sort: '', order: 'desc', search: text(row.ip), filters: {} }));
					const address = (found.rows || []).find(item => item.ip == row.ip);
					if (!address) return { ok: false, message: `${text(row.ip)} is not in the list of IP addresses yet`, data: {} };
					return postJson(`${API}/ban`, { id: address.id, table: 'ipsData', reason: given.input.trim(), category: given.category });
				} catch (e) {
					return { ok: false, message: e instanceof Error ? e.message : 'No answer from the server', data: {} };
				}
			});
		},
	},

	// Reports act on two tables: the report itself and the file it is about.
	{
		key: 'acceptnsfw', label: 'Accept: mark as NSFW', needs: 'some', main: true, done: 'marked as NSFW', blocked: hasBlob,
		run: async (rows, _table) => {
			const outcome = await each(rows, { id: 'filesData', object: 'reported file' }, 'marked as NSFW', async row => {
				const answer = await postJson(`${API}/bulkmoderate`, { table: 'filesData', ids: [Number(row.blob_id)], field: 'nsfw', value: '1', reason: '', category: '' });
				const refused = answer.ok && ((answer.data.failed as unknown[]) || []).length > 0;
				return refused ? { ...answer, ok: false, message: 'The file could not be updated' } : answer;
			});
			const accepted = rows.filter(row => !(outcome.left || []).includes(row));
			for (const id of finishedReports(accepted)) await closeReport(id);
			return outcome;
		},
	},
	{
		key: 'accept', label: 'Accept: ban the file', needs: 'some', danger: true, main: true, done: 'accepted', blocked: hasBlob,
		ask: rows => ({ title: rows.length == 1 ? `Ban the reported file ${shorten(text(rows[0].blob_hash))}` : `Ban ${countOf(rows.length, 'reported file')}`, body: `${rows.some(isNudityReport) ? 'Reported as nudity: marking it as NSFW is usually enough. ' : ''}The report is closed too, unless it names more files that are still up.`, confirm: 'Ban', danger: true, categories: true, input: { label: 'Comment', placeholder: '', value: 'Reported via BUD-09', required: false } }),
		run: async (rows, _table, given) => {
			const outcome = await each(rows, { id: 'filesData', object: 'reported file' }, 'banned', row => postJson(`${API}/ban`, { id: row.blob_id, table: 'filesData', reason: given.input.trim(), category: given.category }));
			const accepted = rows.filter(row => !(outcome.left || []).includes(row));
			const closing = finishedReports(accepted);
			const open = new Set(accepted.map(row => row.id)).size - closing.length;
			let stuck = 0;
			for (const id of closing) if (!(await closeReport(id)).ok) stuck++;
			const notes = [
				open > 0 ? `${countOf(open, 'report')} left open: ${open == 1 ? 'it names' : 'they name'} more files.` : '',
				stuck > 0 ? `${countOf(stuck, 'report')} could not be closed: dismiss ${stuck == 1 ? 'it' : 'them'}.` : '',
			].filter(note => note != '').join(' ');
			return { ...outcome, message: notes != '' ? `${outcome.message}${outcome.ok ? '' : '.'} ${notes}` : outcome.message };
		},
	},
	{
		key: 'dismiss', label: 'Dismiss', needs: 'some', main: true, done: 'dismissed',
		ask: rows => {
			const reports = new Set(rows.map(row => row.id)).size;
			return { title: `Dismiss ${countOf(reports, 'report')}`, body: `Nothing is done to the files. A report that names several files is closed for all of them.`, confirm: 'Dismiss' };
		},
		run: (rows, table) => each(rows.filter((row, index) => rows.findIndex(other => other.id == row.id) == index), table, 'dismissed', row => closeReport(row.id)),
	},
	{
		key: 'blobhide', label: 'Hide file', needs: 'some', done: 'hidden', blocked: hasBlob,
		run: (rows, table) => each(rows, table, 'hidden', row => postJson(`${API}/updaterecord/`, { table: 'filesData', field: 'active', value: 0, id: row.blob_id })),
	},
	{
		key: 'blobshow', label: 'Show file', needs: 'some', done: 'shown', blocked: hasBlob,
		run: (rows, table) => each(rows, table, 'shown', row => postJson(`${API}/updaterecord/`, { table: 'filesData', field: 'active', value: 1, id: row.blob_id })),
	},

	// Bans: one filing covers the whole selection, so it is one request.
	{
		key: 'report', label: 'Mark as reported', needs: 'some', main: true, done: 'marked as reported',
		ask: (rows, table) => ({ title: `Mark ${countOf(rows.length, table.object)} as reported`, body: 'Records that these were reported to an authority, with the reference of the filing.', confirm: 'Mark as reported', input: { label: 'Reference of the report', placeholder: 'Authority and case number', value: '', required: true } }),
		run: async (rows, _table, given) => {
			const answer = await postJson(`${API}/bulkmoderate`, { table: 'bannedData', ids: rows.map(row => row.id), field: 'reported', value: given.input.trim() });
			return { ok: answer.ok, message: answer.message || (answer.ok ? 'Marked as reported.' : 'Could not mark the selection as reported') };
		},
	},
	{
		key: 'deleteobjects', label: 'Delete stored files', needs: 'some', danger: true, done: 'deleted',
		ask: (rows, table) => ({ title: `Delete the stored files of ${countOf(rows.length, table.object)}`, body: 'The files are removed from storage. The ban records stay.', note: 'This cannot be undone.', confirm: 'Delete the files', danger: true }),
		run: async (rows) => {
			const answer = await postJson(`${API}/deleteobjects`, { ids: rows.map(row => row.id) });
			return { ok: answer.ok, message: answer.message || (answer.ok ? 'Files deleted.' : 'Could not delete the files') };
		},
	},

	// Audit log: a notice that failed goes back to the queue.
	{
		key: 'resend', label: 'Send notice again', needs: 'some', main: true, done: 'back in the queue',
		blocked: rows => rows.every(row => row.status == 'failed' || row.status == 'pending') ? '' : 'Only a notice that failed or is waiting can be sent again',
		run: async (rows) => {
			const answer = await postJson(`${API}/bulkmoderate`, { table: 'auditlogData', ids: rows.map(row => row.id), field: 'status', value: 'pending' });
			return { ok: answer.ok, message: answer.ok ? `${countOf(Number(answer.data.processed) || rows.length, 'notice')} back in the queue.` : answer.message };
		},
	},
];

/**
 * The actions a table offers on its selection, in the order they are listed.
 * @param keys - Action names of the table definition. "add" and "edit" are dialogs of the table itself.
 * @returns Their specifications.
 */
const actionsFor = (keys: string[]): ActionSpec[] => {
	return keys.map(key => ACTIONS.find(action => action.key == key)).filter((action): action is ActionSpec => action != undefined);
};

export { reportWords, isNudityReport, actionsFor, finishedReports, named };
export type { ActionSpec, Ask, Given, Outcome, TableInfo };
