import { useState } from 'preact/hooks';
import { bucketName } from '../../lib/dash-format.js';
import type { DashTrend } from '../../../lib/frontend/dashboard.js';
import { Bars, BucketPicker, useBucket, useSeries } from './Bars.js';

/**
 * What comes in, on the overview: every count of the current day, week, month or
 * year next to the one before, and the chart of the one chosen.
 */
const Activity = ({ trends }: { trends: DashTrend[] }) => {
	const [bucket, setBucket] = useBucket();
	const [chosen, setChosen] = useState(trends[0].module);
	const { series, of } = useSeries(trends.map(trend => ({ module: trend.module, field: trend.chart.field })), bucket);
	const shown = trends.find(trend => trend.module == chosen) || trends[0];

	return (
		<section class="nc-ov-act" aria-labelledby="ov-act">
			<div class="nc-trend-head">
				<h2 id="ov-act">Activity</h2>
				<BucketPicker bucket={bucket} onPick={setBucket} />
			</div>
			<div class="nc-ov-act-body">
				<ul class="nc-ov-series" aria-label="What to show in the chart">
					{trends.map(({ module, chart }) => {
						const points = series[module]?.points;
						const [before, now] = points ? points.slice(-2).map(point => point.count) : [0, 0];
						return (
							<li key={module}>
								<button type="button" aria-pressed={module == shown.module} onClick={() => setChosen(module)}>
									<span class="nc-ov-series-name">{chart.label}</span>
									{points
										? <><strong>{now.toLocaleString('en')}</strong><span class="nc-ov-series-sub">{bucketName(of, 0)}, {before.toLocaleString('en')} {bucketName(of, 1)}</span></>
										: <><strong>{series[module] ? '—' : <span class="nc-skel" style={{ width: '4ch' }}>&nbsp;</span>}</strong><span class="nc-ov-series-sub">{series[module] ? 'did not answer' : <span class="nc-skel" style={{ width: '16ch' }}>&nbsp;</span>}</span></>}
								</button>
							</li>
						);
					})}
				</ul>
				<div class="nc-trend">
					<h3><a href={`/dashboard/${shown.section}`}>{shown.chart.name}</a> per {of}</h3>
					<Bars name={shown.chart.name} bucket={of} series={series[shown.module]} waiting={of != bucket} />
				</div>
			</div>
		</section>
	);
};

export { Activity };
