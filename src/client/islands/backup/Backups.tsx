import { useEffect, useState } from 'preact/hooks';
import type { BackupPart, BackupRecord, BackupState } from '../../../interfaces/backup.js';
import { getJson, postJson } from '../../lib/dash-api.js';

const URL = '/api/v2/admin/backups';
const READ_MS = 30000;
const READ_RUNNING_MS = 2000;

const NAMES: Record<BackupPart, string> = { relay: 'relay', database: 'database', settings: 'settings', files: 'files' };

const size = (bytes: number): string => {
	const gb = bytes / 1024 ** 3;
	return gb >= 1 ? `${gb.toLocaleString('en', { maximumFractionDigits: gb < 10 ? 1 : 0 })} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
};
const long = (ms: number): string => ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < 3600000 ? `${Math.round(ms / 60000)} min` : `${(ms / 3600000).toFixed(1)} h`;

const when = (at: number): string => {
	const day = new Date(at), today = new Date();
	const time = day.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
	const away = Math.round((new Date(day).setHours(0, 0, 0, 0) - today.setHours(0, 0, 0, 0)) / 86400000);
	if (away >= -1 && away <= 1) return `${['yesterday', 'today', 'tomorrow'][away + 1]} at ${time}`;
	return `${day.toLocaleDateString('en', { month: 'short', day: 'numeric', ...(day.getFullYear() != new Date().getFullYear() ? { year: 'numeric' } : {}) })} at ${time}`;
};
const first = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
const what = (record: BackupRecord): string => record.parts.map(part => NAMES[part.part]).join(', ');
// The files are one folder for every copy, so they go apart.
const all = (record: BackupRecord): number => record.parts.reduce((sum, part) => sum + (part.part == 'files' ? 0 : part.bytes), 0);
const filesOf = (record: BackupRecord): number => record.parts.find(part => part.part == 'files')?.bytes ?? 0;

/** The copies of the server, how the last one went and a button to make one now. */
const Backups = () => {
	const [state, setState] = useState<BackupState | null>(null);
	const [error, setError] = useState('');
	const [busy, setBusy] = useState(false);

	const read = (): Promise<void> => getJson<BackupState>(URL).then(next => { setState(next); setError(''); }).catch(e => setError(e.message));
	useEffect(() => { void read(); }, []);
	const running = state?.running == true;
	useEffect(() => {
		const timer = setInterval(() => { if (!document.hidden) void read(); }, running ? READ_RUNNING_MS : READ_MS);
		return () => clearInterval(timer);
	}, [running]);

	const start = async (): Promise<void> => {
		setBusy(true);
		const answer = await postJson(URL, {});
		await read();
		if (!answer.ok) setError(answer.message);
		setBusy(false);
	};

	if (!state) return <p class="nc-bk-note" role="status">{error || 'Reading…'}</p>;

	const [last] = state.history;
	const good = state.history.find(record => record.error == '');
	const next = state.next > 0 ? `The next one is ${when(state.next)}.` : 'The automatic ones are off.';

	return (
		<div class="nc-bk">
			<section class="nc-bk-last" aria-live="polite">
				<div>
					<h2>{running ? 'Making a copy' : !last ? 'There are no copies yet' : last.error != '' ? 'The last one failed' : `Last one ${when(last.at)}`}</h2>
					<p class="nc-bk-note">
						{running ? (state.part ? `Copying the ${NAMES[state.part]}. The server goes on as always.` : 'Starting.')
							: last && last.error != '' ? `${first(last.error)}. ${good ? `The last good one is from ${when(good.at)}.` : 'There is no good one.'} ${next}`
								: last ? `It was read to the end and is good. ${next}` : next}
						{' '}<a href="/settings/backups">Change it in Settings</a>
					</p>
					{error != '' && <p class="nc-bk-error" role="alert">{error}</p>}
				</div>
				<button type="button" class="nc-button nc-button-primary" disabled={running || busy} onClick={() => void start()}>{running ? 'Making a copy' : 'Back up now'}</button>
			</section>

			{state.sameDisk && (
				<p class="nc-set-note" data-tone="warning">
					<strong>Your copies are on the same disk as the server.</strong> If the disk breaks they go with it. Choose another folder in Settings, or collect them from another machine.
				</p>
			)}

			{state.history.length > 0 && (
				<section aria-labelledby="bk-copies">
					<h2 id="bk-copies">Copies</h2>
					<p class="nc-bk-note">In <code>{state.folder}</code></p>
					<table class="nc-acs-table nc-bk-table">
						<thead><tr><th scope="col">Made</th><th scope="col">What</th><th scope="col">Size</th><th scope="col">Took</th><th scope="col">Result</th></tr></thead>
						<tbody>
							{state.history.map(record => (
								<tr key={`${record.at}`}>
									<th scope="row">{first(when(record.at))}{record.locked && record.error == '' && <small>With password</small>}</th>
									<td>{what(record)}</td>
									<td>{record.error == '' ? size(all(record)) : ''}{filesOf(record) > 0 && <small>and {size(filesOf(record))} of files</small>}</td>
									<td>{record.error == '' ? long(record.took) : ''}</td>
									<td data-state={record.error == '' ? 'good' : 'bad'}>{record.error == '' ? 'Checked' : first(record.error)}</td>
								</tr>
							))}
						</tbody>
					</table>
				</section>
			)}

			<section aria-labelledby="bk-back">
				<h2 id="bk-back">Bringing one back</h2>
				<p class="nc-bk-note">It is a command on the server, with the server stopped. <a href="/documentation/backups#bringing-it-back" target="_blank" rel="noopener">See the steps<span class="nc-sr">, in a new tab</span></a></p>
			</section>
		</div>
	);
};

export { Backups };
