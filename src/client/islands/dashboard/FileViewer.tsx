import { useEffect, useRef, useState } from 'preact/hooks';
import { getJson, postJson } from '../../lib/dash-api.js';
import { moduleDataUrl, text } from '../../lib/dash-format.js';
import type { Row, TableQuery } from '../../lib/dash-format.js';
import { applyField, toRow } from '../../lib/mod-queue.js';
import type { ModField } from '../../lib/mod-queue.js';
import type { DashTable } from '../../../lib/frontend/dashboard.js';
import { Viewer } from '../moderation/Viewer.js';
import { actionsFor } from './actions.js';
import type { ActionSpec, Given } from './actions.js';
import type { BarAction } from './ActionBar.js';
import { AskDialog } from './AskDialog.js';
import type { Category } from './AskDialog.js';

type Notice = { ok: boolean; message: string };
type FileViewerProps = {
	table: Pick<DashTable, 'id' | 'module' | 'object' | 'actions'>;
	categories: Category[];
	// The page on screen and the query it came from: stepping past its end asks for more of the same.
	rows: Row[];
	query: TableQuery;
	total: number;
	start: Row;
	// One file and no list to step through: opened from a report or a ban.
	single?: boolean;
	// Not shown until asked for.
	cover?: boolean;
	// A question of the page is open on top.
	paused?: boolean;
	// What can be done to the report the file came from.
	extra?: BarAction[];
	// What was said of the file.
	about?: string;
	// A list the page steps through itself: the reports, one after another.
	steps?: { position: string; last: boolean; onNext: () => void };
	// The answer to what was done to the one before.
	said?: Notice | null;
	// The file was banned or marked NSFW from here.
	onDone?: (what: 'ban' | 'nsfw', notice: Notice) => void;
	onClose: () => void;
};

const API = '/api/v2/admin';
const idOf = (row: Row): number => Number(row.id);

// A file that changed here may not be in the filtered list of the server any more.
const matches = (row: Row, filters: Record<string, string>): boolean => Object.entries(filters).every(([field, value]) => {
	if (value == '') return true;
	return value.startsWith('!') ? text(row[field]) != value.slice(1) : text(row[field]) == value;
});

const recategorize: ActionSpec = {
	key: 'recategorize', label: 'Change category', needs: 'one', done: 'recategorised',
	ask: () => ({ title: 'Change the category of the ban', body: 'Leaving CSAM or SERVICE_ABUSE lifts the uploader bans; entering them bans the uploader.', confirm: 'Change category', categories: true, input: { label: 'Reason', placeholder: 'What the record will say', value: '', required: false } }),
	run: async (on, _table, given) => {
		const answer = await postJson(`${API}/recategorizeban`, { ids: on.map(idOf), category: given.category, reason: given.input.trim() });
		return { ok: answer.ok, message: answer.message || (answer.ok ? 'Category changed.' : 'The category could not be changed') };
	},
};

/**
 * A file of the table in the viewer of the moderation queue: look at it,
 * change its state and its comments, and step to the next one.
 */
const FileViewer = ({ table, categories, rows, query, total, start, single = false, cover = false, paused = false, extra = [], about = '', steps, said = null, onDone, onClose }: FileViewerProps) => {
	const [list, setList] = useState<Row[]>(rows);
	const [index, setIndex] = useState(() => Math.max(0, rows.findIndex(row => idOf(row) == idOf(start))));
	const [exhausted, setExhausted] = useState(query.offset + rows.length >= total);
	const [question, setQuestion] = useState<ActionSpec | null>(null);
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState<Notice | null>(said);
	const [error, setError] = useState('');
	const [comments, setComments] = useState(text(list[index]?.comments));
	const loading = useRef(false);
	// The comments could not be saved once: closing again leaves without them.
	const letGo = useRef(false);

	const row = list[index];
	useEffect(() => setComments(text(row?.comments)), [row?.id]);
	if (!row) return null;

	const file = toRow({ ...row, filesize: row.filebytes });
	const saved = text(row.comments);
	const patch = (id: number, change: Row): void => setList(now => now.map(item => idOf(item) == id ? { ...item, ...change } : item));

	const storeComments = async (): Promise<boolean> => {
		setBusy(true);
		const answer = await postJson(`${API}/updaterecord/`, { table: table.id, field: 'comments', value: comments, id: row.id });
		setBusy(false);
		if (answer.ok) patch(file.id, { comments });
		setNotice(answer.ok ? { ok: true, message: 'Comments saved' } : { ok: false, message: `The comments were not saved: ${answer.message}` });
		return answer.ok;
	};

	const step = async (delta: number): Promise<void> => {
		const next = index + delta;
		if (next < 0 || busy || loading.current || (steps && steps.last)) return;
		// What was typed goes with the file, not away.
		if (comments != saved && !await storeComments()) return;
		if (steps) {
			steps.onNext();
			return;
		}
		if (next < list.length) {
			setNotice(null);
			setIndex(next);
			return;
		}
		if (exhausted) return;
		loading.current = true;
		try {
			const offset = query.offset + list.filter(item => matches(item, query.filters)).length;
			const data = await getJson<{ rows: Row[] }>(moduleDataUrl(table.module, { ...query, offset }));
			const got = Array.isArray(data.rows) ? data.rows : [];
			const added = got.filter(item => !list.some(known => idOf(known) == idOf(item)));
			if (got.length < query.limit) setExhausted(true);
			if (added.length == 0) {
				setExhausted(true);
				setNotice({ ok: true, message: 'That was the last file.' });
				return;
			}
			setList(now => [...now, ...added]);
			setNotice(null);
			setIndex(next);
		} catch (e) {
			setNotice({ ok: false, message: e instanceof Error ? e.message : 'No answer from the server' });
		} finally {
			loading.current = false;
		}
	};

	const toggle = async (field: ModField): Promise<void> => {
		const value = file[field] == 1 ? 0 : 1;
		setBusy(true);
		const answer = await postJson(`${API}/bulkmoderate`, { table: table.id, ids: [file.id], field, value: String(value), reason: '', category: '' });
		setBusy(false);
		const failed = (answer.data.failed as unknown[] || []).map(Number).includes(file.id);
		if (!answer.ok || failed) {
			setNotice({ ok: false, message: answer.ok ? 'The file could not be updated' : answer.message });
			return;
		}
		const after = applyField(file, field, value);
		patch(file.id, { checked: after.checked, nsfw: after.nsfw, active: after.active, visibility: after.visibility });
		setNotice({ ok: true, message: 'Saved' });
		if (field == 'nsfw' && value == 1) onDone?.('nsfw', { ok: true, message: 'Marked as NSFW.' });
	};

	const saveComments = async (e: Event): Promise<void> => {
		e.preventDefault();
		await storeComments();
	};
	const close = async (): Promise<void> => {
		if (busy) return;
		if (comments != saved && !letGo.current && !await storeComments()) {
			letGo.current = true;
			setNotice({ ok: false, message: 'The comments could not be saved. Close again to leave without them' });
			return;
		}
		onClose();
	};

	// The classifier and a ban write more than one field: the row is read again.
	const reread = async (): Promise<void> => {
		try {
			const data = await getJson<{ rows: Row[] }>(moduleDataUrl(table.module, { offset: 0, limit: 25, sort: '', order: 'desc', search: file.filename, filters: {} }));
			const fresh = (data.rows || []).find(item => idOf(item) == file.id);
			if (fresh) patch(file.id, fresh);
		} catch {
			// The action was done; the table reads it again on closing.
		}
	};

	const run = async (action: ActionSpec, given: Given): Promise<void> => {
		setBusy(true);
		setError('');
		const outcome = await action.run([row], table, given);
		if (outcome.ok && action.key == 'ban') patch(file.id, { banned: 1 });
		if (outcome.ok && action.key != 'remove') await reread();
		setBusy(false);
		if (!outcome.ok && action.ask) {
			setError(outcome.message);
			return;
		}
		setQuestion(null);
		setNotice(outcome);
		if (outcome.ok && action.key == 'ban') onDone?.('ban', outcome);
		if (!outcome.ok || action.key != 'remove') return;
		const left = list.filter(item => idOf(item) != file.id);
		if (left.length == 0) {
			onClose();
			return;
		}
		setList(left);
		setIndex(Math.min(index, left.length - 1));
	};

	const begin = (action: ActionSpec | undefined): void => {
		if (!action || busy) return;
		setNotice(null);
		setError('');
		if (action.ask) setQuestion(action);
		else run(action, { input: '', category: '' });
	};

	const actions = actionsFor(table.actions);
	const ask = question?.ask ? question.ask([row], table) : null;
	const more = actions.filter(action => action.key == 'moderate' || action.key == 'remove' || (action.key == 'pay' && row.transactionid && Number(row.paid) != 1));

	return (
		<>
			<Viewer row={file} position={steps ? steps.position : `${(query.offset + index + 1).toLocaleString('en')} / ${total.toLocaleString('en')}`} first={index == 0} last={steps ? steps.last : exhausted && index >= list.length - 1}
				busy={busy} notice={notice} paused={paused || question != null} single={single} cover={cover}
				onStep={step} onToggle={toggle} onBan={actions.some(action => action.key == 'ban') ? () => { if (file.banned != 1) begin(actions.find(action => action.key == 'ban')); } : undefined} onRecategorize={() => begin(recategorize)} onClose={close}>
				{about != '' && <p class="nc-mod-says">{about}</p>}
				{extra.length > 0 && <div class="nc-mod-switches" role="group" aria-label="The report">{extra.map(action => <button key={action.key} type="button" class="nc-button nc-button-small" data-tone={action.danger ? 'danger' : undefined} disabled={busy} onClick={action.run}>{action.label}</button>)}</div>}
				<form class="nc-mod-comments" onSubmit={saveComments}>
					<label for="file-comments">Comments</label>
					<textarea class="nc-input" id="file-comments" rows={3} value={comments} onInput={e => setComments(e.currentTarget.value)} />
					{comments != saved && <button type="submit" class="nc-button nc-button-small nc-button-primary" disabled={busy}>Save comments</button>}
				</form>
				{more.length > 0 && <div class="nc-mod-switches">
					{more.map(action => <button key={action.key} type="button" class="nc-button nc-button-small" data-tone={action.danger ? 'danger' : undefined} disabled={busy} onClick={() => begin(action)}>{action.label}</button>)}
				</div>}
			</Viewer>
			{question && ask && <AskDialog key={question.key} ask={ask} categories={categories} busy={busy} error={error} onConfirm={given => run(question, given)} onCancel={() => { setQuestion(null); setError(''); }} />}
		</>
	);
};

export { FileViewer };
