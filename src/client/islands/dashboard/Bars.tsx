import { useEffect, useRef, useState } from 'preact/hooks';
import { getJson } from '../../lib/dash-api.js';
import { BUCKETS, bucketName, bucketSeries } from '../../lib/dash-format.js';
import type { Bucket, Point } from '../../lib/dash-format.js';

const COUNT_URL = '/api/v2/admin/modulecountdata';
const REFRESH_MS = 2 * 60 * 1000;
const KEPT = 'nc-dash-bucket';

// Drawing box of the bars, in SVG units. The labels are HTML around it.
const W = 720;
const H = 180;

// A round number at or above the tallest bar, so the scale reads in whole steps.
const ceiling = (max: number): number => {
	if (max <= 4) return 4;
	const step = Math.pow(10, Math.floor(Math.log10(max)));
	for (const factor of [1, 2, 4, 5, 10]) if (step * factor >= max) return step * factor;
	return step * 10;
};

/** Day, week, month or year: one choice for every chart of the dashboard, kept in this browser. */
const useBucket = (): [Bucket, (bucket: Bucket) => void] => {
	const [bucket, setBucket] = useState<Bucket>(() => {
		try { return BUCKETS.find(option => option == localStorage.getItem(KEPT)) || 'day'; } catch { return 'day'; }
	});
	return [bucket, next => {
		setBucket(next);
		try { localStorage.setItem(KEPT, next); } catch { /* not kept */ }
	}];
};

type Source = { module: string; field: string };
// `before` is what the period before this one had by this time, null when it isn't known.
type Series = { points: Point[] | null; before: number | null; failure: string };

/**
 * How many rows came in per day, week, month or year, for one or more sources.
 * Each one shows as soon as it arrives, and what was read before shows at once
 * while it is read again.
 * @returns By module; one that isn't there is still on its way.
 */
const useSeries = (sources: Source[], bucket: Bucket): Record<string, Series> => {
	const [read, setRead] = useState<Partial<Record<Bucket, Record<string, Series>>>>({});
	useEffect(() => {
		let stale = false;
		const ask = ({ module, field }: Source): void => {
			getJson<{ data?: { bucket?: unknown; count?: unknown }[]; before?: unknown; today?: string }>(`${COUNT_URL}?module=${encodeURIComponent(module)}&action=bucketCount&field=${encodeURIComponent(field)}&bucket=${bucket}`)
				.then((answer): Series => {
					// The days are the ones of the server.
					const today = /^\d{4}-\d\d-\d\d$/.test(answer.today || '') ? new Date(`${answer.today}T12:00:00`) : new Date();
					return { points: bucketSeries(bucket, Array.isArray(answer.data) ? answer.data : [], today), before: typeof answer.before == 'number' ? answer.before : null, failure: '' };
				})
				.catch((e): Series => ({ points: null, before: null, failure: e instanceof Error ? e.message : 'No answer from the server' }))
				.then(series => { if (!stale) setRead(all => ({ ...all, [bucket]: { ...all[bucket], [module]: series } })); });
		};
		sources.forEach(ask);
		const timer = setInterval(() => { if (!document.hidden) sources.forEach(ask); }, REFRESH_MS);
		return () => { stale = true; clearInterval(timer); };
	}, [bucket]);
	return read[bucket] || {};
};

const BucketPicker = ({ bucket, onPick }: { bucket: Bucket; onPick: (bucket: Bucket) => void }) => (
	<div class="nc-segmented" role="group" aria-label="Count by">
		{BUCKETS.map(option => <button key={option} type="button" aria-pressed={bucket == option} onClick={() => onPick(option)}>{option[0].toUpperCase() + option.slice(1)}</button>)}
	</div>
);

type BarsProps = { name: string; bucket: Bucket; series: Series | undefined };

/**
 * The bars of one series and, under them, what the one pointed at says. The
 * last one is still filling, so it is drawn as an outline. While another count
 * arrives the last bars stay as a grey shape that says so.
 */
const Bars = ({ name, bucket, series }: BarsProps) => {
	const [at, setAt] = useState(-1);
	useEffect(() => setAt(-1), [bucket, name]);

	const last = useRef<Point[] | null>(null);
	if (series?.points) last.current = series.points;
	const waiting = !series;
	const points = series ? series.points : last.current;
	if (series?.failure) return <p class="nc-dash-hint nc-trend-failed" data-state="bad">Could not load the counts: {series.failure}</p>;
	// The same boxes as the chart, empty: nothing moves when the counts arrive.
	if (!points) return (
		<div class="nc-trend-figure" role="status">
			<div class="nc-trend-plot" aria-hidden="true">
				<div class="nc-trend-scale"><span>&nbsp;</span></div>
				<div class="nc-trend-wait nc-skel"></div>
				<div class="nc-trend-axis"><span>&nbsp;</span></div>
			</div>
			<p class="nc-trend-read">Counting by {bucket}…</p>
		</div>
	);

	const end = points.length - 1;
	const top = ceiling(Math.max(0, ...points.map(point => point.count)));
	const slot = W / points.length;
	const every = Math.ceil(points.length / 10);
	const sum = points.reduce((total, point) => total + point.count, 0);
	const start = points.findIndex(point => point.count > 0);
	// Of the finished ones, since there is something to count.
	const usual = start >= 0 && start < end ? (sum - points[end].count) / (end - start) : 0;
	const say = (n: number): string => (n < 10 ? Math.round(n * 10) / 10 : Math.round(n)).toLocaleString('en');

	const move = (e: KeyboardEvent): void => {
		const to = { ArrowLeft: at < 0 ? end : at - 1, ArrowRight: at < 0 ? 0 : at + 1, Home: 0, End: end, Escape: -1 }[e.key];
		if (to == undefined || waiting) return;
		e.preventDefault();
		setAt(e.key == 'Escape' ? -1 : Math.min(end, Math.max(0, to)));
	};

	return (
		<figure class="nc-trend-figure" aria-busy={waiting} data-waiting={waiting ? '' : undefined}>
			<div class="nc-trend-plot">
				<div class="nc-trend-scale" aria-hidden="true"><span>{top.toLocaleString('en')}</span><span>{(top / 2).toLocaleString('en')}</span><span>0</span></div>
				<svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" tabIndex={0} aria-label={`${name} per ${bucket}, last ${points.length}: ${sum.toLocaleString('en')} in all. The arrow keys read one by one.`} onMouseLeave={() => setAt(-1)} onBlur={() => setAt(-1)} onKeyDown={move}>
					<line x1="0" x2={W} y1="0.5" y2="0.5" class="nc-trend-rule" />
					<line x1="0" x2={W} y1={H / 2} y2={H / 2} class="nc-trend-rule" />
					<line x1="0" x2={W} y1={H - 0.5} y2={H - 0.5} class="nc-trend-base" />
					{points.map((point, index) => {
						const height = point.count == 0 ? 0 : Math.max(2, point.count / top * H);
						return (
							<g key={index} onMouseEnter={() => { if (!waiting) setAt(index); }} onClick={() => { if (!waiting) setAt(index); }}>
								<rect x={index * slot} y="0" width={slot} height={H} class="nc-trend-hit" />
								{height > 0 && <rect x={index * slot + slot * 0.15} y={H - height} width={slot * 0.7} height={height} class="nc-trend-bar" data-open={index == end ? '' : undefined} data-on={at == index ? '' : undefined} />}
							</g>
						);
					})}
				</svg>
				<div class="nc-trend-axis" aria-hidden="true">
					{points.map((point, index) => <span key={index} data-minor={(end - index) % (every * 3) == 0 ? undefined : ''}>{(end - index) % every == 0 ? point.label : ''}</span>)}
				</div>
			</div>
			<figcaption class="nc-trend-read" aria-live="polite">
				{waiting ? <span>Counting by {bucket}…</span> : at >= 0 && at <= end
					? <span><strong>{points[at].count.toLocaleString('en')}</strong> {at == end ? `${bucketName(bucket, 0)} so far` : `${bucket == 'day' ? 'on' : bucket == 'week' ? 'in the week of' : 'in'} ${points[at].label}`}</span>
					: sum == 0
						? <span>Nothing in the last {points.length} {bucket}s.</span>
						: <><span><strong>{sum.toLocaleString('en')}</strong> in {points.length} {bucket}s</span>{usual > 0 && <span><strong>{say(usual)}</strong> a {bucket} on average</span>}</>}
			</figcaption>
			{/* In a box: a table takes the height of its rows whatever its own says. */}
			<div class="nc-sr">
				<table>
					<caption>{name} per {bucket}</caption>
					<tbody>{points.map((point, index) => <tr key={index}><th scope="row">{point.label}</th><td>{point.count}</td></tr>)}</tbody>
				</table>
			</div>
		</figure>
	);
};

export { Bars, BucketPicker, useBucket, useSeries };
