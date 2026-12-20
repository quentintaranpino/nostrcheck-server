import { useEffect, useRef, useState } from 'preact/hooks';
import { getJson } from '../../lib/dash-api.js';
import type { DashMetricGroup, DashTrend } from '../../../lib/frontend/dashboard.js';
import { FigureList, useFigures } from './Figures.js';
import { Trend } from './Trend.js';

type OverviewProps = { groups: DashMetricGroup[]; trends: DashTrend[]; version: string };
type Update = { latest: string; url: string };

/**
 * The state of the server on one screen: what is running, how much of it,
 * how it has grown, and where to go for each thing. One poller reads every
 * figure, and stops while the page is hidden or scrolled away.
 */
const Overview = ({ groups, trends, version }: OverviewProps) => {
	const root = useRef<HTMLDivElement>(null);
	const { figures, reading } = useFigures(groups.flatMap(group => group.metrics), root);
	const [update, setUpdate] = useState<Update | null>(null);

	useEffect(() => {
		// The same check and the same "dismissed" key as the old dashboard.
		getJson<{ updateAvailable?: boolean; checkFailed?: boolean; latestVersion?: string; releaseUrl?: string }>('/api/v2/admin/updates')
			.then(status => {
				if (status.checkFailed || !status.updateAvailable || !status.latestVersion) return;
				let dismissed = false;
				try { dismissed = localStorage.getItem(`update-dismissed:${status.latestVersion}`) == '1'; } catch { /* shown */ }
				if (!dismissed) setUpdate({ latest: status.latestVersion, url: status.releaseUrl || '' });
			})
			.catch(() => undefined);
	}, []);

	const dismiss = (): void => {
		if (update) try { localStorage.setItem(`update-dismissed:${update.latest}`, '1'); } catch { /* not kept */ }
		setUpdate(null);
	};

	return (
		<div class="nc-ov">
			<p class="nc-ov-state" role="status" data-state={reading.failed ? 'bad' : ''}>
				{version != '' && <span>Version {version}</span>}
				<span>{reading.at == '' ? 'Reading…' : reading.failed ? `Some figures did not answer at ${reading.at}; trying again` : `Read at ${reading.at}`}</span>
			</p>

			{update && (
				<p class="nc-set-note nc-ov-update" data-tone="info">
					<span>Version <strong>{update.latest}</strong> is out.{update.url != '' && <> <a href={update.url} target="_blank" rel="noopener noreferrer">Release notes</a></>}</span>
					<button type="button" class="nc-linkbutton" onClick={dismiss}>Dismiss</button>
				</p>
			)}

			<div ref={root}>
				{groups.map(group => (
					<section class="nc-ov-group" key={group.label} aria-labelledby={`ov-${group.label}`}>
						<h2 id={`ov-${group.label}`}>{group.label}</h2>
						<FigureList metrics={group.metrics} figures={figures} links />
					</section>
				))}
			</div>

			{trends.length > 0 && (
				<div class="nc-ov-trends">
					{trends.map(trend => <Trend key={trend.section} module={trend.module} chart={trend.chart} href={`/dashboard/${trend.section}`} />)}
				</div>
			)}
		</div>
	);
};

export { Overview };
