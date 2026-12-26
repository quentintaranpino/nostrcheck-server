/**
 * Nostr profiles (kind 0) from a few public relays, for authors this server
 * has no profile for. Every relay at once; a newer profile from a slower relay
 * replaces an older one. Results are kept for the page's life.
 */
import { calm } from './calm.js';

const RELAYS = ['wss://purplepag.es', 'wss://relay.primal.net', 'wss://relay.damus.io'];
const TIMEOUT_MS = 5000;

interface Profile { name: string; about: string; picture: string; created: number }

const clean = (value: unknown, max: number): string =>
	typeof value === 'string' ? calm(value).replace(/\s+/g, ' ').trim().slice(0, max) : '';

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

const known = new Map<string, Profile>();

// Calls onProfile for each author as its best profile so far arrives. Resolves once every relay has answered or given up.
const loadProfiles = async (hexes: string[], onProfile: (hex: string, profile: Profile) => void): Promise<void> => {
	const authors = [...new Set(hexes.filter(hex => /^[a-f0-9]{64}$/.test(hex)))];
	for (const hex of authors) { const hit = known.get(hex); if (hit) onProfile(hex, hit); }
	const wanted = authors.filter(hex => !known.has(hex));
	if (wanted.length == 0) return;
	await Promise.all(RELAYS.map(url =>
		fetchProfiles(url, wanted).then(found => {
			for (const [hex, profile] of found) {
				const current = known.get(hex);
				if (current && current.created >= profile.created) continue;
				known.set(hex, profile);
				onProfile(hex, profile);
			}
		}).catch(() => undefined)));
};

export { loadProfiles };
export type { Profile };
