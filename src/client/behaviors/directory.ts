/**
 * Directory page. The server renders every card; this only improves them:
 * - the domain dropdown submits on change,
 * - an avatar that fails to load falls back to the initial under it,
 * - cards whose profile this relay doesn't have (data-profile="missing") get
 *   their name, picture and bio from a few public relays. Only the pubkeys of
 *   this page are asked for, once, with a short timeout.
 */

const RELAYS = ['wss://purplepag.es', 'wss://relay.primal.net', 'wss://relay.damus.io'];
const TIMEOUT_MS = 5000;

interface Profile { name: string; about: string; picture: string; created: number }

const clean = (value: unknown, max: number): string =>
	typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';

// Newest kind 0 per author, from one relay. Resolves on EOSE, on error or on timeout.
const fetchProfiles = (url: string, authors: string[]): Promise<Map<string, Profile>> => new Promise(resolve => {
	const found = new Map<string, Profile>();
	let socket: WebSocket;
	try { socket = new WebSocket(url); } catch { resolve(found); return; }
	const finish = (): void => {
		clearTimeout(timer);
		try { socket.close(); } catch { /* already closed */ }
		resolve(found);
	};
	const timer = window.setTimeout(finish, TIMEOUT_MS);
	const sub = 'dir' + Math.random().toString(36).slice(2, 8);
	socket.addEventListener('open', () => socket.send(JSON.stringify(['REQ', sub, { kinds: [0], authors }])));
	socket.addEventListener('error', finish);
	socket.addEventListener('message', message => {
		let data: unknown;
		try { data = JSON.parse(String(message.data)); } catch { return; }
		if (!Array.isArray(data)) return;
		if (data[0] == 'EOSE' && data[1] == sub) { finish(); return; }
		if (data[0] != 'EVENT' || data[1] != sub) return;
		const event = data[2] as { pubkey?: string, created_at?: number, content?: string, kind?: number };
		if (!event || event.kind != 0 || typeof event.pubkey != 'string' || !authors.includes(event.pubkey)) return;
		let content: Record<string, unknown> = {};
		try { content = JSON.parse(event.content || '{}'); } catch { return; }
		const previous = found.get(event.pubkey);
		const created = Number(event.created_at) || 0;
		if (previous && previous.created >= created) return;
		const picture = typeof content.picture == 'string' && /^https?:\/\/[^\s"'<>]+$/i.test(content.picture) ? content.picture : '';
		found.set(event.pubkey, {
			name: clean(content.display_name, 64) || clean(content.name, 64),
			about: clean(content.about, 160),
			picture,
			created,
		});
	});
});

const applyProfile = (card: HTMLElement, profile: Profile): void => {
	const name = card.querySelector<HTMLElement>('[data-field="name"]');
	const about = card.querySelector<HTMLElement>('[data-field="about"]');
	if (name && profile.name) name.textContent = profile.name;
	if (about && profile.about) about.textContent = profile.about;
	const avatar = card.querySelector<HTMLElement>('.nc-person-avatar');
	if (avatar && profile.picture && !avatar.querySelector('img')) {
		const img = document.createElement('img');
		img.alt = '';
		img.loading = 'lazy';
		img.decoding = 'async';
		img.referrerPolicy = 'no-referrer';
		img.src = profile.picture;
		avatar.append(img);
	}
	const initial = card.querySelector<HTMLElement>('.nc-person-initial');
	if (initial && profile.name) initial.textContent = profile.name.slice(0, 1).toUpperCase();
	card.removeAttribute('data-profile');
};

const initDirectory = (): void => {

	const filters = document.querySelector<HTMLFormElement>('[data-dir-filters]');
	filters?.querySelector<HTMLSelectElement>('[data-dir-autosubmit]')?.addEventListener('change', () => filters.requestSubmit());

	const grid = document.querySelector<HTMLElement>('[data-directory]');
	if (!grid) return;

	// error doesn't bubble: listen in the capture phase for every avatar at once.
	grid.addEventListener('error', event => {
		if (event.target instanceof HTMLImageElement) event.target.remove();
	}, true);

	const missing = [...grid.querySelectorAll<HTMLElement>('[data-profile="missing"]')];
	const authors = [...new Set(missing.map(card => card.dataset.hex || '').filter(hex => /^[a-f0-9]{64}$/.test(hex)))];
	if (authors.length == 0) return;

	// Every relay at once; each card takes the first profile that arrives for it
	// and a newer one from a slower relay replaces it.
	const best = new Map<string, Profile>();
	for (const url of RELAYS) {
		fetchProfiles(url, authors).then(found => {
			for (const [hex, profile] of found) {
				const current = best.get(hex);
				if (current && current.created >= profile.created) continue;
				best.set(hex, profile);
				for (const card of missing) if (card.dataset.hex == hex) applyProfile(card, profile);
			}
		}).catch(() => undefined);
	}
};

export { initDirectory };
