import { useEffect, useRef, useState } from 'preact/hooks';
import { getJson } from '../../lib/dash-api.js';
import { pollVisible } from '../../lib/poll.js';

type OverviewProps = { modules: string[]; version: string; relayMemoryDays?: number };

// Where a figure comes from. "status" and "relay" are one request each for
// all their figures; a "count" is a query of its own, asked for less often.
type Source =
	| { from: 'status' | 'relay'; field: string }
	| { from: 'count'; module: string; action: string; field: string; show: 'total' | 'field' | 'both'; fieldLabel?: string; every: number };

// note: a fixed line under the figure, for what the number does not cover.
type Metric = { key: string; label: string; unit?: string; href?: string; note?: string; source: Source };
type Group = { label: string; module: string; metrics: Metric[] };
type Figure = { main: string; sub: string; approximate: boolean; failed: boolean };
type Update = { latest: string; url: string };

// One beat of the poller. Status figures are read on every beat; counts every N beats.
const BEAT = 5000;
const COUNT_URL = '/api/v2/admin/modulecountdata';

const count = (module: string, field: string, every: number, action: string = 'count', show: 'total' | 'field' | 'both' = 'both', fieldLabel: string = 'checked'): Source => {
	return { from: 'count', module, action, field, show, fieldLabel, every };
};

const GROUPS: Group[] = [
	{
		label: 'Server', module: '', metrics: [
			{ key: 'uptime', label: 'Uptime', source: { from: 'status', field: 'uptime' } },
			{ key: 'ram', label: 'Memory', unit: 'MB', source: { from: 'status', field: 'ramUsage' } },
			{ key: 'cpu', label: 'CPU', unit: '%', source: { from: 'status', field: 'cpuUsage' } },
			{ key: 'warnings', label: 'Warnings logged', href: '/dashboard/logs', source: count('logger', '', 2, 'countWarning', 'total') },
		],
	},
	{
		label: 'People', module: 'nostraddress', metrics: [
			{ key: 'users', label: 'Users', href: '/dashboard/users', source: count('nostraddress', 'checked', 12) },
			{ key: 'domains', label: 'Domains', href: '/dashboard/domains', source: count('domains', 'id', 12, 'count', 'total') },
		],
	},
	{
		label: 'Media', module: 'media', metrics: [
			{ key: 'files', label: 'Files', href: '/dashboard/files', source: count('media', 'checked', 12) },
			{ key: 'queue', label: 'Classifier queue', source: { from: 'status', field: 'moderationQueue' } },
		],
	},
	{
		label: 'Payments', module: 'payments', metrics: [
			{ key: 'transactions', label: 'Transactions', href: '/dashboard/payments', source: count('payments', 'paid', 12, 'count', 'both', 'paid') },
			{ key: 'unpaid', label: 'Unpaid', unit: 'sats', source: count('payments', '', 12, 'unpaidTransactions', 'total') },
			{ key: 'balance', label: 'Server balance', unit: 'sats', source: count('payments', '', 12, 'serverBalance', 'total') },
		],
	},
	{
		label: 'Relay', module: 'relay', metrics: [
			{ key: 'events', label: 'Events', href: '/dashboard/relay', source: count('relay', 'synced', 3, 'countSynced', 'both', 'in memory') },
			{ key: 'connections', label: 'Connections', href: '/dashboard/connections', source: { from: 'relay', field: 'websocketConnections' } },
			{ key: 'workers', label: 'Workers', source: { from: 'relay', field: 'workerCount' } },
			// Size of the in-memory chunk store: only the events of the last relay.memoryDays,
			// not the whole relay. To be replaced by the LMDB store size / events once relay.storage switches.
			{ key: 'memory', label: 'Events held in memory', unit: 'MB', note: 'memory', source: { from: 'relay', field: 'usedMemory' } },
			{ key: 'queue-events', label: 'Queue, events', source: { from: 'relay', field: 'queueLength' } },
			{ key: 'queue-heavy', label: 'Queue, heavy', source: { from: 'relay', field: 'heavyTasksLength' } },
			{ key: 'queue-light', label: 'Queue, light', source: { from: 'relay', field: 'lightTasksLength' } },
			{ key: 'pending', label: 'Pending writes', source: { from: 'relay', field: 'pendingEvents' } },
			{ key: 'pending-delete', label: 'Pending deletes', source: { from: 'relay', field: 'pendingDeleteEvents' } },
		],
	},
	{
		label: 'Lightning', module: 'lightning', metrics: [
			{ key: 'lightning', label: 'Redirects', href: '/dashboard/lightning', source: count('lightning', 'id', 12, 'count', 'total') },
		],
	},
];

const number = (value: unknown): string => {
	const n = Number(value);
	return value == null || value === '' || !Number.isFinite(n) ? String(value ?? '') : n.toLocaleString('en', { maximumFractionDigits: 1 });
};

// "12:34:56" as hours and minutes; longer than a day reads in days.
const uptime = (value: unknown): string => {
	const parts = String(value ?? '').split(':').map(Number);
	if (parts.length != 3 || parts.some(part => !Number.isFinite(part))) return String(value ?? '');
	const [hours, minutes] = parts;
	return hours >= 48 ? `${Math.floor(hours / 24)} d ${hours % 24} h` : `${hours} h ${minutes} min`;
};

/**
 * The state of the server on one screen: what is running, how much of it,
 * and where to go for each thing. One poller reads everything, and stops
 * while the page is hidden or scrolled away.
 */
const Overview = ({ modules, version, relayMemoryDays }: OverviewProps) => {
	const notes: Record<string, string> = { memory: relayMemoryDays && relayMemoryDays > 0 ? `last ${relayMemoryDays} days, not the total` : 'all events' };
	const groups = GROUPS.filter(group => group.module == '' || modules.includes(group.module));
	const [figures, setFigures] = useState<Record<string, Figure>>({});
	const [state, setState] = useState<{ at: string; failed: boolean }>({ at: '', failed: false });
	const [update, setUpdate] = useState<Update | null>(null);
	const root = useRef<HTMLDivElement>(null);
	const beat = useRef(0);

	const read = async (): Promise<void> => {
		const turn = beat.current++;
		const next: Record<string, Figure> = {};
		let failed = false;
		const failedFigure: Figure = { main: '—', sub: '', approximate: false, failed: true };

		const whole = async (from: 'status' | 'relay', url: string): Promise<void> => {
			const wanted = groups.flatMap(group => group.metrics).filter(metric => metric.source.from == from);
			if (wanted.length == 0) return;
			try {
				const data = await getJson<Record<string, unknown>>(url);
				for (const metric of wanted) {
					const value = data[(metric.source as { field: string }).field];
					next[metric.key] = { main: metric.key == 'uptime' ? uptime(value) : number(value), sub: '', approximate: false, failed: false };
				}
			} catch {
				failed = true;
				for (const metric of wanted) next[metric.key] = failedFigure;
			}
		};

		const one = async (metric: Metric): Promise<void> => {
			const source = metric.source;
			if (source.from != 'count' || turn % source.every != 0) return;
			try {
				const data = await getJson<{ total?: unknown; field?: unknown; approximate?: unknown }>(`${COUNT_URL}?module=${encodeURIComponent(source.module)}&action=${encodeURIComponent(source.action)}&field=${encodeURIComponent(source.field)}`);
				next[metric.key] = {
					main: number(data.total),
					sub: source.show == 'both' ? `${number(data.field)} ${source.fieldLabel}` : '',
					approximate: data.approximate === true,
					failed: false,
				};
			} catch {
				failed = true;
				next[metric.key] = failedFigure;
			}
		};

		await Promise.all([
			whole('status', '/api/v2/admin/status'),
			whole('relay', '/api/v2/relay/status'),
			...groups.flatMap(group => group.metrics).map(one),
		]);

		setFigures(current => ({ ...current, ...next }));
		setState({ at: new Date().toLocaleTimeString('en-GB'), failed });
		if (failed) throw new Error('A figure could not be read');
	};

	useEffect(() => {
		read().catch(() => undefined);
		const stop = root.current ? pollVisible(root.current, BEAT, read) : undefined;

		// The same check and the same "dismissed" key as the old dashboard.
		getJson<{ updateAvailable?: boolean; checkFailed?: boolean; latestVersion?: string; releaseUrl?: string }>('/api/v2/admin/updates')
			.then(status => {
				if (status.checkFailed || !status.updateAvailable || !status.latestVersion) return;
				let dismissed = false;
				try { dismissed = localStorage.getItem(`update-dismissed:${status.latestVersion}`) == '1'; } catch { /* shown */ }
				if (!dismissed) setUpdate({ latest: status.latestVersion, url: status.releaseUrl || '' });
			})
			.catch(() => undefined);

		return stop;
	}, []);

	const dismiss = (): void => {
		if (update) try { localStorage.setItem(`update-dismissed:${update.latest}`, '1'); } catch { /* not kept */ }
		setUpdate(null);
	};

	return (
		<div class="nc-ov" ref={root}>
			<p class="nc-ov-state" role="status" data-state={state.failed ? 'bad' : ''}>
				{version != '' && <span>Version {version}</span>}
				<span>{state.at == '' ? 'Reading…' : state.failed ? `Some figures did not answer at ${state.at}; trying again` : `Read at ${state.at}`}</span>
			</p>

			{update && (
				<p class="nc-set-note nc-ov-update" data-tone="info">
					<span>Version <strong>{update.latest}</strong> is out.{update.url != '' && <> <a href={update.url} target="_blank" rel="noopener noreferrer">Release notes</a></>}</span>
					<button type="button" class="nc-linkbutton" onClick={dismiss}>Dismiss</button>
				</p>
			)}

			{groups.map(group => (
				<section class="nc-ov-group" key={group.label} aria-labelledby={`ov-${group.label}`}>
					<h2 id={`ov-${group.label}`}>{group.label}</h2>
					<dl class="nc-ov-figures">
						{group.metrics.map(metric => {
							const figure = figures[metric.key];
							const body = (
								<>
									<dt>{metric.label}</dt>
									<dd data-wait={figure ? undefined : ''} data-state={figure?.failed ? 'bad' : undefined} title={figure?.approximate ? 'An estimate: the table is too large to count on every read' : figure?.failed ? 'Did not answer' : ''}>
										{figure ? <>{figure.approximate ? '~' : ''}{figure.main}{metric.unit && !figure.failed && <span class="nc-ov-unit"> {metric.unit}</span>}</> : '\u00a0'}
									</dd>
									{figure && figure.sub != '' && <dd class="nc-ov-sub">{figure.sub}</dd>}
									{metric.note && <dd class="nc-ov-sub">{notes[metric.note]}</dd>}
								</>
							);
							return metric.href
								? <a class="nc-ov-figure" key={metric.key} href={metric.href}>{body}</a>
								: <div class="nc-ov-figure" key={metric.key}>{body}</div>;
						})}
					</dl>
				</section>
			))}
		</div>
	);
};

export { Overview };
