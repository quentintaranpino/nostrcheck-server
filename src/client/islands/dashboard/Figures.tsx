import { useEffect, useRef, useState } from 'preact/hooks';
import type { RefObject } from 'preact';
import { getJson } from '../../lib/dash-api.js';
import { pollVisible } from '../../lib/poll.js';
import type { DashMetric } from '../../../lib/frontend/dashboard.js';

// `bad` asks for attention; `href` overrides where the figure links to.
type Figure = { main: string; sub: string; approximate: boolean; failed: boolean; bad?: boolean; href?: string };
type InsightValue = { value?: unknown; sub?: unknown; state?: unknown; href?: unknown };
type Reading = { at: string; failed: boolean };

// One beat of the poller. Status figures are read on every beat; counts every N beats.
const BEAT = 5000;
const COUNT_URL = '/api/v2/admin/modulecountdata';

const number = (value: unknown): string => {
	const n = Number(value);
	return value == null || value === '' || !Number.isFinite(n) ? String(value ?? '') : n.toLocaleString('en', { maximumFractionDigits: 1 });
};

// "12:34:56" as hours and minutes; longer than two days reads in days.
const uptime = (value: unknown): string => {
	const parts = String(value ?? '').split(':').map(Number);
	if (parts.length != 3 || parts.some(part => !Number.isFinite(part))) return String(value ?? '');
	const [hours, minutes] = parts;
	return hours >= 48 ? `${Math.floor(hours / 24)} d ${hours % 24} h` : `${hours} h ${minutes} min`;
};

const fromCountries = (value: unknown): string => {
	const count = Object.keys(value || {}).filter(code => code != 'T1').length;
	return count == 0 ? '' : `${count} ${count == 1 ? 'country' : 'countries'}`;
};

/**
 * Reads a set of figures and keeps them fresh: one poller for all of them,
 * stopped while the element is off screen or the page hidden.
 * @param metrics - The figures to read (lib/frontend/dashboard.ts).
 * @param root - Element whose visibility drives the poller.
 * @returns The figures read so far by key, and when the last reading was.
 */
const useFigures = (metrics: DashMetric[], root: RefObject<HTMLElement | null>): { figures: Record<string, Figure>; reading: Reading } => {
	const [figures, setFigures] = useState<Record<string, Figure>>({});
	const [reading, setReading] = useState<Reading>({ at: '', failed: false });

	useEffect(() => {
		if (metrics.length == 0) return;
		let beat = 0;

		const read = async (): Promise<void> => {
			const turn = beat++;
			const next: Record<string, Figure> = {};
			let failed = false;
			const failedFigure: Figure = { main: '—', sub: '', approximate: false, failed: true };

			const whole = async (from: 'status' | 'relay' | 'insights', url: string): Promise<void> => {
				const wanted = metrics.filter(metric => metric.source.from == from);
				if (wanted.length == 0) return;
				try {
					const data = await getJson<Record<string, unknown>>(url);
					for (const metric of wanted) {
						const value = data[(metric.source as { field: string }).field];
						if (from == 'insights') {
							const insight = (value || {}) as InsightValue;
							next[metric.key] = insight.value === undefined
								? { main: '—', sub: 'not available here', approximate: false, failed: false }
								: { main: number(insight.value), sub: typeof insight.sub == 'string' ? insight.sub : '', approximate: false, failed: false, bad: insight.state == 'bad', href: typeof insight.href == 'string' && insight.href.startsWith('/') ? insight.href : undefined };
							continue;
						}
						next[metric.key] = { main: metric.key == 'uptime' ? uptime(value) : number(value), sub: metric.key == 'connections' ? fromCountries(data.countries) : '', approximate: false, failed: false };
					}
				} catch {
					failed = true;
					for (const metric of wanted) next[metric.key] = failedFigure;
				}
			};

			const one = async (metric: DashMetric): Promise<void> => {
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
				// Read once a minute on the server, so every beat is a cached answer.
				whole('insights', '/api/v2/admin/insights'),
				...metrics.map(one),
			]);

			setFigures(current => ({ ...current, ...next }));
			setReading({ at: new Date().toLocaleTimeString('en-GB'), failed });
			if (failed) throw new Error('A figure could not be read');
		};

		read().catch(() => undefined);
		return root.current ? pollVisible(root.current, BEAT, read) : undefined;
	}, []);

	return { figures, reading };
};

type FigureListProps = { metrics: DashMetric[]; figures: Record<string, Figure> };

const Value = ({ metric, figure }: { metric: DashMetric; figure: Figure | undefined }) => (
	<dd data-wait={figure ? undefined : ''} data-state={figure?.failed ? 'bad' : figure?.bad ? 'alert' : undefined} title={figure?.approximate ? 'An estimate: the table is too large to count on every read' : figure?.failed ? 'Did not answer' : ''}>
		{figure ? <>{figure.approximate ? '~' : ''}{figure.main}{metric.unit && !figure.failed && <span class="nc-ov-unit"> {metric.unit}</span>}</> : '\u00a0'}
	</dd>
);

/**
 * A row of figures: the number, what it counts and, when there is one, the
 * part of it that matters. A figure not read yet keeps its place with a
 * placeholder of the same size, so nothing moves when the number arrives.
 */
const FigureList = ({ metrics, figures }: FigureListProps) => (
	<dl class="nc-ov-figures">
		{metrics.map(metric => {
			const figure = figures[metric.key];
			const twoLines = metric.note != undefined || metric.source.from == 'insights' || (metric.source.from == 'count' && metric.source.show == 'both');
			return (
				<div class="nc-ov-figure" key={metric.key}>
					<dt>{metric.label}</dt>
					<Value metric={metric} figure={figure} />
					{twoLines && <dd class="nc-ov-sub" data-wait={figure || metric.note ? undefined : ''}>{metric.note || (figure && figure.sub != '' ? figure.sub : '\u00a0')}</dd>}
				</div>
			);
		})}
	</dl>
);

/** The same figures one under another, name on the left and number on the right: the quiet part of the overview. */
const FigureRows = ({ metrics, figures }: FigureListProps) => (
	<dl class="nc-ov-rows">
		{metrics.map(metric => (
			<div key={metric.key}>
				<dt>{metric.section ? <a href={`/dashboard/${metric.section}`}>{metric.label}</a> : metric.label}</dt>
				{(metric.note || figures[metric.key]?.sub) && <dd class="nc-ov-sub">{metric.note || figures[metric.key].sub}</dd>}
				<Value metric={metric} figure={figures[metric.key]} />
			</div>
		))}
	</dl>
);

/**
 * The figures of one section, above its table: the ones the old dashboard
 * kept on screen as cards whatever the tab.
 */
const FigureStrip = ({ metrics }: { metrics: DashMetric[] }) => {
	const root = useRef<HTMLDivElement>(null);
	const { figures } = useFigures(metrics, root);
	if (metrics.length == 0) return null;
	return <div class="nc-strip" ref={root}><FigureList metrics={metrics} figures={figures} /></div>;
};

export { useFigures, FigureRows, FigureStrip };
export type { Figure, Reading };
