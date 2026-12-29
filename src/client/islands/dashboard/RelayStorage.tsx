import { useEffect, useState } from 'preact/hooks';
import { getJson, postJson } from '../../lib/dash-api.js';
import { settingsFetch } from '../../lib/settings-confirm.js';
import type { OldCopy } from '../../../interfaces/relaystore.js';
import { AskDialog } from './AskDialog.js';
import type { Ask } from './actions.js';

const URL = '/api/v2/admin/relaystorage';
// Keeping the copy is a fine choice: asked again after a month.
const LATER = 'nc-relay-copy-later';
const LATER_MS = 30 * 24 * 60 * 60 * 1000;
const READ_MS = 5000;

const size = (bytes: number): string => {
	const gb = bytes / 1024 ** 3;
	return gb >= 1 ? `${gb.toLocaleString('en', { maximumFractionDigits: gb < 10 ? 1 : 0 })} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
};

const isLater = (step: string): boolean => {
	try {
		const [kept, at] = (localStorage.getItem(LATER) || '').split(':');
		return kept == step && Date.now() - Number(at) < LATER_MS;
	} catch { return false; }
};

/**
 * The way of an updated server to LMDB, in three steps: the events are moved by themselves, and
 * then the admin can stop writing the copy in the database and delete it. Those two have no
 * way back, so both explain it first.
 */
const RelayStorage = () => {
	const [copy, setCopy] = useState<OldCopy | null>(null);
	const [asking, setAsking] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	// How much came back, once it is deleted.
	const [freed, setFreed] = useState(0);

	const read = (): Promise<void> => getJson<OldCopy>(URL).then(setCopy).catch(() => undefined);
	useEffect(() => { void read(); }, []);

	const step = copy?.step || '';
	useEffect(() => {
		if (step != 'move' && step != 'freeing') return;
		const timer = setInterval(() => {
			getJson<OldCopy>(URL).then(next => { if (step == 'freeing' && next.step == '' && next.error == '') setFreed(copy?.bytes || 1); setCopy(next); }).catch(() => undefined);
		}, READ_MS);
		return () => clearInterval(timer);
	}, [step]);

	if (!copy || (step == '' && freed == 0) || ((step == 'leave' || step == 'free') && isLater(step))) return null;

	const events = copy.events.toLocaleString('en');
	const ask: Ask = step == 'leave' ? {
		title: 'Keep the relay events only in LMDB?',
		body: `LMDB has your ${events} events. From now on the database gets no more of them, which means less disk, less memory and a start in seconds. Users, files and payments stay in the database.`,
		note: 'There is no way back without losing the events that arrive later. Make a copy of the LMDB folder first, and from now on include it in your backups.',
		confirm: 'Use only LMDB',
	} : {
		title: 'Delete the old copy of the events?',
		body: `The relay has run on LMDB alone since ${new Date(copy.since).toLocaleDateString('en', { day: 'numeric', month: 'long' })}, with ${events} events. This deletes the ones left in the database, about ${size(copy.bytes)}. Those you banned or acted on stay.`,
		note: 'It can\'t be undone. Make sure you have a copy of the LMDB folder.',
		confirm: 'Delete the old copy',
		danger: true,
	};

	const at = step == 'move' ? 0 : step == 'leave' ? 1 : step == '' ? 3 : 2;
	const mb = 1024 ** 2;
	const moving = copy.phase == 'space' ? `It needs ${size(copy.needed * mb)} free and there are ${size(copy.free * mb)}. It goes on by itself when there is room.`
		: copy.phase == 'failed' ? 'Something went wrong and it will try again by itself. The logs say why.'
		: copy.phase == 'waiting' ? 'It starts when the relay has loaded.'
		: 'The relay works as always meanwhile, and answers from the database.';
	const steps = [
		{ name: at == 0 ? `Moving the events to LMDB${copy.phase == 'running' ? `, ${copy.percent}%` : ''}` : 'The events are in LMDB', text: at == 0 ? moving : `${events} events, and the relay already answers from there.` },
		{ name: at > 1 ? 'The database gets no more events' : 'Stop writing a copy in the database', text: at == 1 ? 'Each event is still written twice. Without the copy the relay needs less memory and starts in seconds.' : at == 0 ? 'When the move ends, if you want to.' : '' },
		{ name: at == 3 ? `The old copy is deleted, ${size(freed)} free` : step == 'freeing' ? 'Deleting the old copy' : `Delete the old copy${copy.bytes > 0 ? `, ${size(copy.bytes)}` : ''}`, text: step == 'freeing' ? 'The relay goes on as always meanwhile.' : at == 2 ? 'Nobody reads it. Give it some days first, in case you want it.' : '' },
	];
	const bad = copy.error != '' || (at == 0 && (copy.phase == 'space' || copy.phase == 'failed'));

	const later = (): void => {
		try { localStorage.setItem(LATER, `${step}:${Date.now()}`); } catch { /* until the page is closed */ }
		setCopy(null);
	};

	const run = async (): Promise<void> => {
		setBusy(true);
		setError('');
		const answer = await postJson(URL, { step }, settingsFetch);
		setBusy(false);
		if (!answer.ok) { setError(answer.message); return; }
		setAsking(false);
		await read();
	};

	return (
		<section class="nc-ov-move" aria-labelledby="ov-move" data-tone={bad ? 'warning' : undefined}>
			<div class="nc-ov-move-head">
				<h2 id="ov-move">{at == 3 ? 'The relay runs on LMDB' : 'The relay moves to LMDB'}</h2>
				{at == 3 ? <button type="button" class="nc-linkbutton" onClick={() => setFreed(0)}>Close</button> : step != 'move' && step != 'freeing' && <button type="button" class="nc-linkbutton" onClick={later}>Not now</button>}
			</div>
			<ol>
				{steps.map(({ name, text }, i) => (
					<li key={i} data-state={i < at ? 'done' : i == at ? 'now' : 'next'} aria-current={i == at ? 'step' : undefined}>
						<strong>{name}{i < at && <span class="nc-sr">, done</span>}</strong>
						{text != '' && <span>{text}</span>}
						{i == at && copy.error != '' && <span role="alert">{copy.error}</span>}
						{i == 0 && at == 0 && copy.phase == 'running' && <div class="nc-ov-progress" role="progressbar" aria-label="Moving the events to LMDB" aria-valuemin={0} aria-valuemax={100} aria-valuenow={copy.percent}><i style={{ width: `${copy.percent}%` }} /></div>}
						{i == at && (step == 'leave' || step == 'free') && <button type="button" class="nc-button nc-button-small" onClick={() => { setError(''); setAsking(true); }}>{step == 'leave' ? 'Use only LMDB' : 'Free the space'}</button>}
					</li>
				))}
			</ol>
			{asking && <AskDialog ask={ask} categories={[]} busy={busy} error={error} onConfirm={() => { void run(); }} onCancel={() => setAsking(false)} />}
		</section>
	);
};

export { RelayStorage };
