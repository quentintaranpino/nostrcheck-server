import type { DashChart } from '../../../lib/frontend/dashboard.js';
import { Bars, BucketPicker, useBucket, useSeries } from './Bars.js';

type TrendProps = { module: string; chart: DashChart };

/**
 * Over a table: how many of its rows came in per day, week, month or year.
 */
const Trend = ({ module, chart }: TrendProps) => {
	const [bucket, setBucket] = useBucket();
	const { series, of } = useSeries([{ module, field: chart.field }], bucket);
	return (
		<section class="nc-trend" aria-labelledby={`trend-${module}`}>
			<div class="nc-trend-head">
				<h2 id={`trend-${module}`}>{chart.name} per {of}</h2>
				<BucketPicker bucket={bucket} onPick={setBucket} />
			</div>
			<Bars name={chart.name} bucket={of} series={series[module]} waiting={of != bucket} />
		</section>
	);
};

export { Trend };
