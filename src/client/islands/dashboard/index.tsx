import { render } from 'preact';
import { useState } from 'preact/hooks';
import type { Mount } from '../index.js';
import type { DashMetric, DashMetricGroup, DashTable, DashTrend } from '../../../lib/frontend/dashboard.js';
import type { Category } from './AskDialog.js';
import { DataTable } from './DataTable.js';
import { FigureStrip } from './Figures.js';
import { Overview } from './Overview.js';
import { Trend } from './Trend.js';
import { WorldMap } from './WorldMap.js';
import { countryName } from '../../lib/country.js';

// The map over the table of connections: a country pressed on it is the one the table shows.
const Connections = ({ table, categories }: { table: DashTable; categories: Category[] }) => {
	const [country, setCountry] = useState(() => new URLSearchParams(location.search).get('f.country') || '');
	return <><WorldMap country={country} onPick={setCountry} /><DataTable table={table} categories={categories} outside={{ field: 'country', value: country, name: countryName(country), clear: () => setCountry('') }} /></>;
};

/**
 * Mounts a page of the dashboard.
 * @param el - The `<div data-island="dashboard">` element.
 * @param props - What dashboardPageProps built (lib/frontend/dashboard.ts): `table`, `categories` and `metrics` for a section; `groups` and `trends` for the overview; `map` for the connections, that go on a map.
 */
const mount: Mount = (el, props) => {
	const table = props.table as DashTable | undefined;
	if (table) {
		const categories = (props.categories as Category[]) || [];
		render(<><FigureStrip metrics={(props.metrics as DashMetric[]) || []} />{table.chart && <Trend module={table.module} chart={table.chart} />}{props.map === true ? <Connections table={table} categories={categories} /> : <DataTable table={table} categories={categories} />}</>, el);
		return;
	}
	render(<Overview groups={(props.groups as DashMetricGroup[]) || []} trends={(props.trends as DashTrend[]) || []} />, el);
};

export { mount };
