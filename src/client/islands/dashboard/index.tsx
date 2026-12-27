import { render } from 'preact';
import type { Mount } from '../index.js';
import type { DashMetric, DashMetricGroup, DashTable, DashTrend } from '../../../lib/frontend/dashboard.js';
import type { Category } from './AskDialog.js';
import { DataTable } from './DataTable.js';
import { FigureStrip } from './Figures.js';
import { Overview } from './Overview.js';
import { Trend } from './Trend.js';
import { WorldMap } from './WorldMap.js';

/**
 * Mounts a page of the dashboard.
 * @param el - The `<div data-island="dashboard">` element.
 * @param props - What dashboardPageProps built (lib/frontend/dashboard.ts): `table`, `categories` and `metrics` for a section; `groups` and `trends` for the overview; `map` where the connections go on a map.
 */
const mount: Mount = (el, props) => {
	const table = props.table as DashTable | undefined;
	if (table) {
		render(<><FigureStrip metrics={(props.metrics as DashMetric[]) || []} />{props.map === true && <WorldMap />}{table.chart && <Trend module={table.module} chart={table.chart} />}<DataTable table={table} categories={(props.categories as Category[]) || []} /></>, el);
		return;
	}
	render(<Overview groups={(props.groups as DashMetricGroup[]) || []} trends={(props.trends as DashTrend[]) || []} map={props.map === true} />, el);
};

export { mount };
