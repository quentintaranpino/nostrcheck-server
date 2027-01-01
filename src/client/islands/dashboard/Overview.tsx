import { useRef, useState } from 'preact/hooks';
import type { DashMetricGroup, DashTrend } from '../../../lib/frontend/dashboard.js';
import { FigureRows, useFigures } from './Figures.js';
import type { Figure } from './Figures.js';
import { hide, isHidden, readHidden, showAll } from '../../lib/hidden-notices.js';
import { Activity } from './Activity.js';
import { NewVersion } from './NewVersion.js';
import { RelayStorage } from './RelayStorage.js';

type OverviewProps = { groups: DashMetricGroup[]; trends: DashTrend[] };
type Todo = { key: string; what: string; detail: string; href: string; warning: boolean; main: string };

// The figures that can ask for somebody, most urgent first, and how each one says it.
const ASKS: { key: string; say: (figure: Figure) => string; href?: string; always?: boolean }[] = [
	{ key: 'reports', say: figure => `${figure.main} reported ${figure.main == '1' ? 'file' : 'files'} to handle`, always: true },
	{ key: 'disk-used', say: figure => `The disk is ${figure.main}% full`, href: '/settings/storage' },
	{ key: 'disk-days', say: figure => `The disk fills up in ${figure.main}`, href: '/settings/storage' },
	{ key: 'backup', say: figure => figure.main == 'failed' ? 'The last copy of the server failed' : `No copy of the server for ${figure.main} days` },
	{ key: 'errors', say: figure => `${figure.main} ${figure.main == '1' ? 'error' : 'different errors'} in the log` },
	{ key: 'relay-quiet', say: figure => `No events for ${figure.main} minutes` },
	{ key: 'register-stopped', say: figure => `${figure.main} connections could not register, the limit may be too low` },
	{ key: 'doubts', say: figure => `${figure.main} ${figure.main == '1' ? 'address or group' : 'addresses or groups'} in doubt`, always: true },
	{ key: 'restarts', say: figure => `${figure.main} restarts in 24 h` },
	{ key: 'ai-failed', say: figure => `The classifier failed on ${figure.main} files`, href: '/dashboard/logs' },
	{ key: 'top-uploader', say: figure => `One key uploaded ${figure.main} files` },
	{ key: 'uploads', say: figure => `${figure.main} uploads in 24 h`, href: '/dashboard/files' },
	// A queue is work to do even on a normal day.
	{ key: 'review-pending', say: figure => `${figure.main} ${figure.main == '1' ? 'file' : 'files'} to review`, always: true },
];

const COLUMNS = ['Server', 'People and files', 'Relay and payments'];

const todosOf = (figures: Record<string, Figure>): Todo[] => ASKS.flatMap(({ key, say, href, always }) => {
	const figure = figures[key];
	if (!figure || figure.failed || !(figure.bad || (always && /[1-9]/.test(figure.main)))) return [];
	const oldest = key == 'review-pending' && /[1-9]/.test(figures['review-oldest']?.main || '') ? `, the oldest from ${figures['review-oldest'].main} days ago` : '';
	return [{ key, what: say(figure), detail: figure.sub + oldest, href: figure.href || href || '', warning: figure.bad == true, main: figure.main }];
});

/**
 * The state of the server on one screen: what is running, how much of it,
 * how it has grown, and where to go for each thing. One poller reads every
 * figure, and stops while the page is hidden or scrolled away.
 */
const Overview = ({ groups, trends }: OverviewProps) => {
	const root = useRef<HTMLDivElement>(null);
	const metrics = groups.flatMap(group => group.metrics).filter(metric => metric.on != undefined || ASKS.some(ask => ask.key == metric.key));
	const { figures, reading } = useFigures(metrics, root);
	const [hidden, setHidden] = useState(readHidden);
	const all = todosOf(figures);
	// What is work to do stays until it is done.
	const canHide = (todo: Todo): boolean => todo.warning && !ASKS.some(ask => ask.key == todo.key && ask.always);
	const todos = all.filter(todo => !canHide(todo) || !isHidden(hidden, todo));
	const away = all.length - todos.length;

	return (
		<div class="nc-ov" ref={root}>
			<p class="nc-ov-state" role="status" data-state={reading.failed ? 'bad' : ''}>
				<span>{reading.at == '' ? 'Reading…' : reading.failed ? `Some figures did not answer at ${reading.at}; trying again` : `Read at ${reading.at}`}</span>
			</p>

			<NewVersion />

			{groups.some(group => group.metrics.some(metric => metric.key == 'relay-store')) && <RelayStorage />}

			<section class="nc-ov-todo" aria-labelledby="ov-todo">
				<h2 id="ov-todo">Needs attention</h2>
				{todos.length > 0 && (
					<ul>
						{todos.map(todo => (
							<li key={todo.key} data-tone={todo.warning ? 'warning' : undefined}>
								{todo.href != '' ? <a href={todo.href}>{todo.what}</a> : <span>{todo.what}</span>}
								{todo.detail != '' && <span>{todo.detail}</span>}
								{canHide(todo) && <button type="button" class="nc-linkbutton" aria-label={`Dismiss: ${todo.what}`} onClick={() => setHidden(hide(todo))}>Dismiss</button>}
							</li>
						))}
					</ul>
				)}
				{todos.length == 0 && <p>{reading.at == '' ? <span class="nc-skel" style={{ width: '24ch' }}>&nbsp;</span> : 'Nothing right now.'}</p>}
				{away > 0 && <p class="nc-ov-away">{away} dismissed for a day. <button type="button" class="nc-linkbutton" onClick={() => setHidden(showAll())}>Show</button></p>}
			</section>

			{trends.length > 0 && <Activity trends={trends} />}

			<div class="nc-ov-cols">
				{COLUMNS.map(name => {
					const rows = metrics.filter(metric => metric.on == name);
					return rows.length > 0 && (
						<section key={name} aria-label={name}>
							<h2>{name}</h2>
							<FigureRows metrics={rows} figures={figures} />
						</section>
					);
				})}
			</div>
		</div>
	);
};

export { Overview };
