import { useEffect, useRef, useState } from 'preact/hooks';
import { getJson } from '../../lib/dash-api.js';
import { bucketSeries } from '../../lib/dash-format.js';
import type { DashChart } from '../../../lib/frontend/dashboard.js';

type TrendProps = { module: string; chart: DashChart; href?: string };
type Bucket = 'week' | 'month' | 'year';
type Point = { label: string; count: number };
type Share = { total: number; part: number; approximate: boolean };

const BUCKETS: Bucket[] = ['week', 'month', 'year'];
const COUNT_URL = '/api/v2/admin/modulecountdata';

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

/**
 * Under a table, and on the overview with a link to it: how many rows came in
 * per week, month or year, as bars, and what part of the total has the table's main flag. The counts scan the whole
 * table, so they are asked for only once this scrolls into view.
 */
const Trend = ({ module, chart, href }: TrendProps) => {
	const titleId = `trend-${module}`;
	const [bucket, setBucket] = useState<Bucket>(chart.bucket);
	const [points, setPoints] = useState<Point[] | null>(null);
	const [share, setShare] = useState<Share | null>(null);
	const [failure, setFailure] = useState('');
	const [seen, setSeen] = useState(false);
	const [at, setAt] = useState(-1);
	const root = useRef<HTMLElement>(null);

	useEffect(() => {
		if (!root.current || !('IntersectionObserver' in window)) { setSeen(true); return; }
		const observer = new IntersectionObserver(entries => {
			if (entries.some(entry => entry.isIntersecting)) { setSeen(true); observer.disconnect(); }
		}, { rootMargin: '200px' });
		observer.observe(root.current);
		return () => observer.disconnect();
	}, []);

	useEffect(() => {
		if (!seen) return;
		let stale = false;
		setFailure('');
		getJson<{ data?: { bucket?: unknown; count?: unknown }[] }>(`${COUNT_URL}?module=${encodeURIComponent(module)}&action=bucketCount&field=${encodeURIComponent(chart.field)}&bucket=${bucket}`)
			.then(answer => {
				if (stale) return;
				const data = Array.isArray(answer.data) ? answer.data : [];
				const size = bucket == 'week' ? 52 : bucket == 'month' ? 24 : Math.min(20, data.length || 5);
				setPoints(bucketSeries(bucket, data, size));
			})
			.catch(e => { if (!stale) setFailure(e instanceof Error ? e.message : 'No answer from the server'); });
		return () => { stale = true; };
	}, [seen, bucket]);

	useEffect(() => {
		if (!seen) return;
		getJson<{ total?: unknown; field?: unknown; approximate?: unknown }>(`${COUNT_URL}?module=${encodeURIComponent(module)}&action=count&field=${encodeURIComponent(chart.share)}`)
			.then(answer => setShare({ total: Number(answer.total) || 0, part: Number(answer.field) || 0, approximate: answer.approximate === true }))
			.catch(() => undefined);
	}, [seen]);

	const top = ceiling(Math.max(0, ...(points || []).map(point => point.count)));
	const slot = points && points.length > 0 ? W / points.length : W;
	const every = points ? Math.ceil(points.length / 12) : 1;
	const sum = (points || []).reduce((total, point) => total + point.count, 0);
	const focus = points && at >= 0 && at < points.length ? points[at] : null;
	const percent = share && share.total > 0 ? Math.min(100, Math.round(share.part / share.total * 100)) : 0;

	return (
		<section class="nc-trend" ref={root} aria-labelledby={titleId}>
			<div class="nc-trend-head">
				<h2 id={titleId}>{href ? <a href={href}>{chart.name}</a> : chart.name} per {bucket}</h2>
				<div class="nc-segmented" role="group" aria-label="Group by">
					{BUCKETS.map(option => <button key={option} type="button" aria-pressed={bucket == option} onClick={() => { setAt(-1); setBucket(option); }}>{option[0].toUpperCase() + option.slice(1)}</button>)}
				</div>
			</div>

			<p class="nc-trend-share">
				{!share && <span class="nc-skel" style={{ width: '24ch' }}>&nbsp;</span>}
				{share && share.total > 0 && (
					<>
						<span class="nc-trend-meter" aria-hidden="true"><span style={{ width: `${percent}%` }}></span></span>
						<span><strong>{share.part.toLocaleString('en')}</strong> of {share.approximate ? 'about ' : ''}{share.total.toLocaleString('en')} {chart.shareLabel} ({percent}%)</span>
					</>
				)}
			</p>

			{failure != '' && <p class="nc-dash-hint" data-state="bad">Could not load the counts: {failure}</p>}
			{/* The same boxes as the chart, empty: nothing moves when the counts arrive. */}
			{failure == '' && points == null && (
				<div class="nc-trend-figure" role="status">
					<span class="nc-sr">Loading the chart</span>
					<div class="nc-trend-plot" aria-hidden="true">
						<div class="nc-trend-scale"><span>&nbsp;</span></div>
						<div class="nc-trend-wait nc-skel"></div>
						<div class="nc-trend-axis"><span>&nbsp;</span></div>
					</div>
					<p class="nc-trend-read" aria-hidden="true"><span class="nc-skel" style={{ width: '18ch' }}>&nbsp;</span></p>
				</div>
			)}
			{points != null && failure == '' && (
				<figure class="nc-trend-figure">
					<div class="nc-trend-plot">
						<div class="nc-trend-scale" aria-hidden="true"><span>{top.toLocaleString('en')}</span><span>{(top / 2).toLocaleString('en')}</span><span>0</span></div>
						<svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`${chart.name} per ${bucket}, last ${points.length}: ${sum.toLocaleString('en')} in all`} onMouseLeave={() => setAt(-1)}>
							<line x1="0" x2={W} y1="0.5" y2="0.5" class="nc-trend-rule" />
							<line x1="0" x2={W} y1={H / 2} y2={H / 2} class="nc-trend-rule" />
							<line x1="0" x2={W} y1={H - 0.5} y2={H - 0.5} class="nc-trend-base" />
							{points.map((point, index) => {
								const height = point.count == 0 ? 0 : Math.max(2, point.count / top * H);
								return (
									<g key={index} onMouseEnter={() => setAt(index)}>
										<rect x={index * slot} y="0" width={slot} height={H} class="nc-trend-hit" />
										<rect x={index * slot + slot * 0.15} y={H - height} width={slot * 0.7} height={height} class="nc-trend-bar" data-on={at == index ? '' : undefined} />
									</g>
								);
							})}
						</svg>
						<div class="nc-trend-axis" aria-hidden="true">
							{points.map((point, index) => <span key={index} data-minor={(points.length - 1 - index) % (every * 3) == 0 ? undefined : ''}>{(points.length - 1 - index) % every == 0 ? point.label : ''}</span>)}
						</div>
					</div>
					<figcaption class="nc-trend-read">
						{focus ? <><strong>{focus.count.toLocaleString('en')}</strong> in {focus.label}</> : <><strong>{sum.toLocaleString('en')}</strong> in the last {points.length} {bucket}s</>}
					</figcaption>
					{/* In a box: a table takes the height of its rows whatever its own says. */}
					<div class="nc-sr">
						<table>
							<caption>{chart.name} per {bucket}</caption>
							<tbody>{points.map((point, index) => <tr key={index}><th scope="row">{point.label}</th><td>{point.count}</td></tr>)}</tbody>
						</table>
					</div>
				</figure>
			)}
		</section>
	);
};

export { Trend };
