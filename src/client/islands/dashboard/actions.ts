/**
 * What can be done to the rows of a dashboard table: the label of each
 * action, how many rows it takes, what it asks before running and the
 * request it makes. Same endpoints and bodies as the page this replaces.
 */
import { postJson } from '../../lib/dash-api.js';
import type { Answer } from '../../lib/dash-api.js';
import { countOf, text } from '../../lib/dash-format.js';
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
}

interface ActionSpec {
	key: string;
	label: string;
	needs: Needs;
	danger?: boolean;
	// Why the selection can't take it, "" when it can.
	blocked?: (rows: Row[]) => string;
	ask?: (rows: Row[], table: TableInfo) => Ask;
	run: (rows: Row[], table: TableInfo, given: Given) => Promise<Outcome>;
	// What was done, for the line under the toolbar: "disabled", "banned".
	done: string;
}

const API = '/api/v2/admin';

const named = (rows: Row[], table: TableInfo): string => {
	if (rows.length != 1) return countOf(rows.length, table.object);
	const row = rows[0];
	const name = text(row.username || row.filename || row.domain || row.ip || row.code || row.id);
	return `${table.object} ${name}`;
};

// One request per row, in order, the way the old page did it.
const each = async (rows: Row[], table: TableInfo, done: string, send: (row: Row) => Promise<Answer>): Promise<Outcome> => {
	let failed = 0;
	let reason = '';
	for (const row of rows) {
		const answer = await send(row);
		if (answer.ok) continue;
		failed++;
		if (reason == '') reason = answer.message;
	}
	if (failed == 0) return { ok: true, message: `${countOf(rows.length, table.object)} ${done}.` };
	return { ok: false, message: `${failed} of ${rows.length} not ${done}: ${reason}` };
};

const setField = (field: string, value: number, done: string, label: string, key: string): ActionSpec => ({
	key, label, needs: 'some', done,
	run: (rows, table) => each(rows, table, done, row => postJson(`${API}/updaterecord/`, { table: table.id, field, value, id: row.id })),
});

const hasBlob = (rows: Row[]): string => rows.every(row => !!row.blob_id) ? '' : 'A selected report is about a blob this server does not host';

const closeReport = (row: Row): Promise<Answer> => postJson(`${API}/updaterecord/`, { table: 'eventsData', field: 'checked', value: 1, id: row.id });

const ACTIONS: ActionSpec[] = [
	setField('active', 1, 'enabled', 'Enable', 'enable'),
	setField('active', 0, 'disabled', 'Disable', 'disable'),
	setField('visibility', 1, 'shown in the gallery', 'Show', 'show'),
	setField('visibility', 0, 'hidden from the gallery', 'Hide', 'hide'),
	{
		key: 'admin', label: 'Admin on/off', needs: 'one', done: 'updated',
		ask: (rows, table) => Number(rows[0].allowed) == 1
			? { title: 'Remove admin rights', body: `The ${named(rows, table)} will no longer open the dashboard or the settings.`, confirm: 'Remove admin rights' }
			: { title: 'Make admin', body: `The ${named(rows, table)} will be able to open the dashboard and change every setting.`, confirm: 'Make admin' },
		run: (rows, table) => each(rows, table, 'updated', row => postJson(`${API}/updaterecord/`, { table: table.id, field: 'allowed', value: Number(row.allowed) == 1 ? 0 : 1, id: row.id })),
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
		key: 'ban', label: 'Ban', needs: 'some', danger: true, done: 'banned',
		ask: (rows, table) => ({ title: `Ban ${named(rows, table)}`, body: 'A ban takes the record out of service. Banning a file as CSAM or SERVICE_ABUSE also bans whoever uploaded it.', confirm: 'Ban', danger: true, categories: true, input: { label: 'Comment', placeholder: 'Optional', value: '', required: false } }),
		run: (rows, table, given) => each(rows, table, 'banned', row => postJson(`${API}/ban`, { id: row.id, table: table.id, reason: given.input.trim(), category: given.category })),
	},
	{
		key: 'remove', label: 'Delete', needs: 'some', danger: true, done: 'deleted',
		ask: (rows, table) => ({ title: `Delete ${named(rows, table)}`, body: 'The record is removed from the database.', note: 'This cannot be undone.', confirm: 'Delete', danger: true }),
		run: (rows, table) => each(rows, table, 'deleted', row => postJson(`${API}/deleterecord/`, { table: table.id, id: Number(row.id) })),
	},

	// Reports act on two tables: the report itself and the blob it is about.
	{
		key: 'accept', label: 'Accept: ban the blob', needs: 'some', danger: true, done: 'accepted', blocked: hasBlob,
		ask: (rows, table) => ({ title: `Accept ${countOf(rows.length, table.object)}`, body: 'Each reported blob is banned and its report closed.', confirm: 'Ban and close', danger: true, categories: true, input: { label: 'Comment', placeholder: 'Optional', value: 'Reported via BUD-09', required: false } }),
		run: (rows, table, given) => each(rows, table, 'accepted', async row => {
			const banned = await postJson(`${API}/ban`, { id: row.blob_id, table: 'filesData', reason: given.input.trim(), category: given.category });
			return banned.ok ? closeReport(row) : banned;
		}),
	},
	{
		key: 'dismiss', label: 'Dismiss', needs: 'some', done: 'dismissed',
		ask: (rows, table) => ({ title: `Dismiss ${countOf(rows.length, table.object)}`, body: 'The report is closed and nothing is done to the blob.', confirm: 'Dismiss' }),
		run: (rows, table) => each(rows, table, 'dismissed', closeReport),
	},
	{
		key: 'blobhide', label: 'Hide blob', needs: 'some', done: 'hidden', blocked: hasBlob,
		run: (rows, table) => each(rows, table, 'hidden', row => postJson(`${API}/updaterecord/`, { table: 'filesData', field: 'active', value: 0, id: row.blob_id })),
	},
	{
		key: 'blobshow', label: 'Show blob', needs: 'some', done: 'shown', blocked: hasBlob,
		run: (rows, table) => each(rows, table, 'shown', row => postJson(`${API}/updaterecord/`, { table: 'filesData', field: 'active', value: 1, id: row.blob_id })),
	},

	// Bans: one filing covers the whole selection, so it is one request.
	{
		key: 'report', label: 'Mark as reported', needs: 'some', done: 'marked as reported',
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
];

/**
 * The actions a table offers on its selection, in the order they are listed.
 * @param keys - Action names of the table definition. "add" and "edit" are dialogs of the table itself.
 * @returns Their specifications.
 */
const actionsFor = (keys: string[]): ActionSpec[] => {
	return keys.map(key => ACTIONS.find(action => action.key == key)).filter((action): action is ActionSpec => action != undefined);
};

export { actionsFor, named };
export type { ActionSpec, Ask, Given, Outcome, TableInfo };
