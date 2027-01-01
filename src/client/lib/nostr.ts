/**
 * Talking to Nostr relays from the page: read (REQ until EOSE), publish
 * (EVENT until OK), reachability and NIP-11 info, and signing with the
 * browser extension (NIP-07) or an nsec typed in the page. Shared by the
 * public profile and the account page.
 */
import { calm } from './calm.js';
import { decode } from 'nostr-tools/nip19';

interface NostrEvent { id: string; pubkey: string; created_at: number; kind: number; tags: string[][]; content: string; sig?: string }
interface Filter { kinds?: number[]; authors?: string[]; until?: number; limit?: number }
interface Kind0 { name?: string; display_name?: string; picture?: string; banner?: string; about?: string; website?: string; lud16?: string; nip05?: string; [key: string]: unknown }
interface Signer { getPublicKey: () => Promise<string>; signEvent: (event: object) => Promise<object> }

const DEFAULT_RELAYS = ['wss://relay.damus.io', 'wss://relay.primal.net', 'wss://nos.lol', 'wss://purplepag.es'];
// A first relay list for who has none. purplepag.es stays out: it only takes profiles and lists.
const STARTER_RELAYS = DEFAULT_RELAYS.filter(url => !url.includes('purplepag'));
// The ones with the widest view among those that answer NIP-45 COUNT.
const COUNT_RELAYS = ['wss://relay.ditto.pub', 'wss://relay.primal.net', 'wss://nos.lol'];
const TIMEOUT_MS = 5000;
// Counting a popular key takes a relay longer than reading a few events.
const COUNT_TIMEOUT_MS = 12000;

const now = (): number => Math.floor(Date.now() / 1000);
const safeUrl = (value: unknown): string => typeof value == 'string' && /^https?:\/\/[^\s"'<>]+$/i.test(value.trim()) ? value.trim() : '';
const clean = (value: unknown, max: number): string => typeof value == 'string' ? calm(value).trim().slice(0, max) : '';
const normRelay = (url: string): string => url.trim().replace(/\/+$/, '');
// The key a new account has in this browser signs before an extension, which may hold another one.
let ownSigner: Signer | null = null;
let fromBunker = false;
const setOwnSigner = (own: Signer | null, bunker = false): void => { ownSigner = own; fromBunker = own != null && bunker; };
const hasOwnSigner = (): boolean => ownSigner != null;
// The key isn't here: a bunker signs, and may ask them each time.
const hasBunker = (): boolean => fromBunker;
const signer = (): Signer | null => ownSigner || (window as unknown as { nostr?: Signer }).nostr || null;

// One socket per relay, closed on EOSE or timeout. `answered` tells a relay that
// has nothing from one that never replied.
const ask = (url: string, filter: Filter): Promise<{ events: NostrEvent[], answered: boolean }> => new Promise(resolve => {
	const events: NostrEvent[] = [];
	let socket: WebSocket;
	try { socket = new WebSocket(url); } catch { resolve({ events, answered: false }); return; }
	const sub = 'nc' + Math.random().toString(36).slice(2, 8);
	const finish = (answered: boolean): void => { clearTimeout(timer); try { socket.close(); } catch { /* closed */ } resolve({ events, answered }); };
	const timer = window.setTimeout(() => finish(false), TIMEOUT_MS);
	socket.addEventListener('open', () => socket.send(JSON.stringify(['REQ', sub, filter])));
	socket.addEventListener('error', () => finish(false));
	socket.addEventListener('message', message => {
		let data: unknown;
		try { data = JSON.parse(String(message.data)); } catch { return; }
		if (!Array.isArray(data) || data[1] != sub) return;
		if (data[0] == 'EOSE') { finish(true); return; }
		if (data[0] == 'CLOSED') { finish(false); return; }
		if (data[0] == 'EVENT' && data[2] && typeof data[2] == 'object') events.push(data[2] as NostrEvent);
	});
});
const queryRelay = async (url: string, filter: Filter): Promise<NostrEvent[]> => (await ask(url, filter)).events;

// Every relay at once; events deduplicated by id, newest first.
const query = async (relays: string[], filter: Filter): Promise<NostrEvent[]> => {
	const all = await Promise.all([...new Set(relays)].map(url => queryRelay(url, filter)));
	const seen = new Map<string, NostrEvent>();
	for (const list of all) for (const event of list) if (event && event.id && !seen.has(event.id)) seen.set(event.id, event);
	return [...seen.values()].sort((a, b) => b.created_at - a.created_at);
};

const newest = async (relays: string[], kind: number, author: string): Promise<NostrEvent | null> =>
	(await query(relays, { kinds: [kind], authors: [author], limit: 1 }))[0] || null;

// NIP-45 COUNT, one relay. Null when it doesn't answer or doesn't support it.
const countRelay = (url: string, filter: object): Promise<number | null> => new Promise(resolve => {
	let socket: WebSocket;
	try { socket = new WebSocket(url); } catch { resolve(null); return; }
	const sub = 'nc' + Math.random().toString(36).slice(2, 8);
	const finish = (count: number | null): void => { clearTimeout(timer); try { socket.close(); } catch { /* closed */ } resolve(count); };
	const timer = window.setTimeout(() => finish(null), COUNT_TIMEOUT_MS);
	socket.addEventListener('open', () => socket.send(JSON.stringify(['COUNT', sub, filter])));
	socket.addEventListener('error', () => finish(null));
	socket.addEventListener('message', message => {
		let data: unknown;
		try { data = JSON.parse(String(message.data)); } catch { return; }
		if (!Array.isArray(data) || data[1] != sub) return;
		if (data[0] == 'COUNT') finish(Number.isFinite(data[2]?.count) ? Number(data[2].count) : null);
		else if (data[0] == 'CLOSED') finish(null);
	});
});

// Each relay only counts what it stores, so the largest answer is the closest
// one. onCount gets each better figure as it arrives, or null at the end when
// no relay answered.
const countBest = async (relays: string[], filter: object, onCount: (count: number | null) => void): Promise<void> => {
	let best: number | null = null;
	await Promise.all([...new Set(relays)].map(async url => {
		const count = await countRelay(url, filter);
		if (count == null || (best != null && count <= best)) return;
		best = count;
		onCount(best);
	}));
	if (best == null) onCount(null);
};
// Contact lists naming this key.
const countFollowers = (pubkey: string, onCount: (count: number | null) => void): Promise<void> => countBest(COUNT_RELAYS, { kinds: [3], '#p': [pubkey] }, onCount);
// Its notes, replies included. `also`: the relays the author writes to, or this server's.
const countNotes = (pubkey: string, also: string[], onCount: (count: number | null) => void): Promise<void> => countBest([...also, ...COUNT_RELAYS], { kinds: [1], authors: [pubkey] }, onCount);

// The keys in its contact list. Not on the usual relays: `more` says where else to look.
const countFollowing = async (relays: string[], pubkey: string, more?: () => Promise<string[]>): Promise<number | null> => {
	const event = await newest(relays, 3, pubkey) || (more ? await newest((await more()).filter(url => !relays.includes(url)), 3, pubkey) : null);
	return event ? new Set(event.tags.filter(t => t[0] == 'p').map(t => t[1])).size : null;
};

const publishTo = (url: string, event: NostrEvent): Promise<boolean> => new Promise(resolve => {
	let socket: WebSocket;
	try { socket = new WebSocket(url); } catch { resolve(false); return; }
	const finish = (ok: boolean): void => { clearTimeout(timer); try { socket.close(); } catch { /* closed */ } resolve(ok); };
	const timer = window.setTimeout(() => finish(false), TIMEOUT_MS);
	socket.addEventListener('open', () => socket.send(JSON.stringify(['EVENT', event])));
	socket.addEventListener('error', () => finish(false));
	socket.addEventListener('message', message => {
		try {
			const data = JSON.parse(String(message.data));
			if (Array.isArray(data) && data[0] == 'OK' && data[1] == event.id) finish(data[2] == true);
		} catch { /* not for us */ }
	});
});

// True when at least one relay accepted it.
const publish = async (relays: string[], event: NostrEvent): Promise<boolean> =>
	(await Promise.all([...new Set(relays)].map(url => publishTo(url, event)))).some(Boolean);

const reachable = (url: string): Promise<{ online: boolean, ping: number | null }> => new Promise(resolve => {
	const start = performance.now();
	let socket: WebSocket;
	try { socket = new WebSocket(url); } catch { resolve({ online: false, ping: null }); return; }
	const finish = (online: boolean): void => { clearTimeout(timer); try { socket.close(); } catch { /* closed */ } resolve({ online, ping: online ? Math.round(performance.now() - start) : null }); };
	const timer = window.setTimeout(() => finish(false), 3000);
	socket.addEventListener('open', () => finish(true));
	socket.addEventListener('error', () => finish(false));
});

// NIP-11: the relay's name, description and supported NIPs, when it publishes them.
const relayInfo = async (url: string): Promise<{ name: string, description: string, nips: number[] } | null> => {
	try {
		const response = await fetch(url.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:'), { headers: { Accept: 'application/nostr+json' }, signal: AbortSignal.timeout(2500) });
		if (!response.ok) return null;
		const data = await response.json();
		return {
			name: clean(data.name, 80),
			description: clean(data.description, 280),
			nips: Array.isArray(data.supported_nips) ? data.supported_nips.filter((n: unknown) => typeof n == 'number').slice(0, 40) : [],
		};
	} catch { return null; }
};

// Signs with the extension, or with an nsec typed in the page (checked against the key).
const signEvent = async (template: { kind: number, tags: string[][], content: string, created_at?: number }, pubkey: string, nsec: string): Promise<NostrEvent> => {
	const unsigned = { created_at: now(), ...template, pubkey };
	if (nsec) {
		const decoded = decode(nsec.trim());
		if (decoded.type != 'nsec') throw new Error('That is not an nsec key');
		const { finalizeEvent, getPublicKey } = await import('nostr-tools/pure');
		if (getPublicKey(decoded.data) != pubkey) throw new Error('That key belongs to another account');
		return finalizeEvent(unsigned, decoded.data) as NostrEvent;
	}
	const extension = signer();
	if (!extension) throw new Error('No Nostr browser extension found');
	const signed = await extension.signEvent(unsigned) as NostrEvent;
	if (!signed || signed.pubkey != pubkey) throw new Error('The extension signed with another key');
	return signed;
};

export type { NostrEvent, Filter, Kind0 };
export { ask, COUNT_RELAYS, DEFAULT_RELAYS, STARTER_RELAYS, now, safeUrl, clean, countFollowers, countFollowing, countNotes, normRelay, signer, setOwnSigner, hasBunker, hasOwnSigner, query, newest, publish, reachable, relayInfo, signEvent };
