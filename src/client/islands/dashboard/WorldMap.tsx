import { useEffect, useRef, useState } from 'preact/hooks';
import { getJson } from '../../lib/dash-api.js';
import { countryName } from '../../lib/country.js';
import { pollVisible } from '../../lib/poll.js';

type World = typeof import('../../lib/world.js');
type Place = { code: string; name: string; count: number };

const BEAT = 15000;
// The rest are behind "12 more".
const LISTED = 8;

const people = (count: number): string => `${count.toLocaleString('en')} ${count == 1 ? 'connection' : 'connections'}`;

/**
 * Where the relay's connections come from: the countries, darker the more there
 * are, and the first ones by name. The country is what Cloudflare says of each
 * connection; without it there is nothing to draw and the block is not there.
 * @param country - The code of the one whose connections are in the table, "" for all.
 * @param onPick - Called with the code of the one pressed, or "" when it was already chosen.
 */
const WorldMap = ({ country, onPick }: { country: string; onPick: (code: string) => void }) => {
	const root = useRef<HTMLElement>(null);
	const [world, setWorld] = useState<World | null>(null);
	const [places, setPlaces] = useState<Place[]>([]);
	const [unknown, setUnknown] = useState(0);
	const [over, setOver] = useState('');
	const [all, setAll] = useState(false);

	useEffect(() => {
		const read = async (): Promise<void> => {
			const { countries = {}, websocketConnections = 0 } = await getJson<{ countries?: Record<string, number>; websocketConnections?: number }>('/api/v2/relay/status');
			const found = Object.entries(countries).map(([code, count]) => ({ code, name: countryName(code), count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
			if (found.length > 0) setWorld(await import('../../lib/world.js'));
			setPlaces(found);
			setUnknown(Math.max(0, websocketConnections - found.reduce((sum, place) => sum + place.count, 0)));
		};
		read().catch(() => undefined);
		return root.current ? pollVisible(root.current, BEAT, read) : undefined;
	}, []);

	// Kept in the page while empty, so the poller can see it.
	if (!world || places.length == 0) return <section ref={root} class="nc-map" data-empty />;

	const most = places[0].count;
	const counts = new Map(places.map(place => [place.code, place]));
	// By steps of the square root: one busy country would leave the rest without colour.
	const step = (code: string): number | undefined => {
		const place = counts.get(code);
		return place && Math.max(1, Math.ceil(Math.sqrt(place.count / most) * 5));
	};
	const shown = counts.get(over) || counts.get(country);
	const rest = all ? [] : places.slice(LISTED);
	const hover = (code: string) => ({ 'data-over': over == code || country == code ? '' : undefined, onMouseEnter: () => setOver(code), onMouseLeave: () => setOver('') });
	const pick = (code: string): void => {
		onPick(code == country ? '' : code);
		// On a phone the table is further down.
		const table = root.current?.parentElement?.querySelector('.nc-dt-tools');
		if (table && table.getBoundingClientRect().top > window.innerHeight - 80) table.scrollIntoView({ block: 'center' });
	};
	const mark = (code: string) => ({ 'data-step': step(code), ...hover(code), onClick: () => pick(code) });
	const line = (code: string, name: string, count: number) => (
		<li key={code} {...hover(code)}>
			<button type="button" aria-pressed={country == code} onClick={() => pick(code)}>
				<span>{name}</span><strong>{count.toLocaleString('en')}</strong>
				<i aria-hidden="true" style={{ width: `${Math.min(1, count / most) * 100}%` }} />
			</button>
		</li>
	);

	return (
		<section ref={root} class="nc-map" aria-label="Connections by country">
			<div class="nc-map-body">
				<figure>
					<svg viewBox={`0 0 ${world.WORLD_SIZE.join(' ')}`} aria-hidden="true">
						{Object.entries(world.LAND).map(([code, path]) => <path key={code} d={path} {...(counts.has(code) ? mark(code) : {})} />)}
						{Object.entries(world.POINTS).filter(([code]) => counts.has(code)).map(([code, [x, y]]) => <circle key={code} cx={x} cy={y} r="7" {...mark(code)} />)}
					</svg>
					<figcaption>{shown ? <><strong>{shown.name}</strong> {people(shown.count)}</> : `${places.filter(place => place.code != 'T1').length} countries right now`}</figcaption>
				</figure>
				<ol>
					{places.slice(0, all ? undefined : LISTED).map(({ code, name, count }) => line(code, name, count))}
					{unknown > 0 && line('XX', 'Unknown', unknown)}
					{rest.length > 0 && <li><button type="button" onClick={() => setAll(true)}><span>{rest.length} more</span><strong>{rest.reduce((sum, place) => sum + place.count, 0).toLocaleString('en')}</strong></button></li>}
				</ol>
			</div>
		</section>
	);
};

export { WorldMap };
