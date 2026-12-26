/**
 * What the tools page asks relays: how one is, what a filter brings, and where an
 * event lands. One socket each time, only when the visitor presses the button.
 */
import type { NostrEvent } from './nostr.js';

interface RelayCard { ms: number; name: string; description: string; software: string; version: string; nips: number[]; contact: string; limits: [string, string][] }
interface Answer { events: NostrEvent[]; ms: number; end: 'eose' | 'closed' | 'timeout' | 'unreachable'; reason: string }

const WAIT = 8000;
const text = (value: unknown, max = 200): string => typeof value == 'string' ? value.trim().slice(0, max) : '';

/** A relay address as people write it, or "" when it isn't one. */
const relayUrl = (raw: string): string => {
	const input = raw.trim();
	if (!/^wss?:\/\/[^\s"'<>]+$/i.test(input)) return '';
	try { return new URL(input).href.replace(/\/$/, ''); } catch { return ''; }
};

/** A filter, or a whole ["REQ", ...] message: the object with only fields a relay knows. Null for anything else. */
const readFilter = (raw: string): Record<string, unknown> | null => {
	let value: unknown;
	try { value = JSON.parse(raw); } catch { return null; }
	if (Array.isArray(value) && value[0] == 'REQ') value = value[2];
	if (value == null || typeof value != 'object' || Array.isArray(value)) return null;
	const keys = Object.keys(value);
	return keys.length > 0 && keys.every(key => /^(ids|authors|kinds|since|until|limit|search|#[a-zA-Z])$/.test(key)) ? value as Record<string, unknown> : null;
};

const LIMITS: [string, string][] = [['auth_required', 'Sign-in to read'], ['payment_required', 'Paid'], ['restricted_writes', 'Limited writing'], ['max_message_length', 'Largest message'], ['max_subscriptions', 'Subscriptions at once'], ['max_limit', 'Events per query'], ['min_pow_difficulty', 'Proof of work']];

/** Opens it and reads what it says of itself (NIP-11). Null when it doesn't open. */
const lookAtRelay = async (url: string): Promise<RelayCard | null> => {
	const start = performance.now();
	const [ms, about] = await Promise.all([
		new Promise<number | null>(resolve => {
			let socket: WebSocket;
			try { socket = new WebSocket(url); } catch { resolve(null); return; }
			const finish = (value: number | null): void => { clearTimeout(timer); try { socket.close(); } catch { /* closed */ } resolve(value); };
			const timer = setTimeout(() => finish(null), WAIT);
			socket.addEventListener('open', () => finish(Math.round(performance.now() - start)));
			socket.addEventListener('error', () => finish(null));
		}),
		fetch(url.replace(/^ws/i, 'http'), { headers: { Accept: 'application/nostr+json' }, signal: AbortSignal.timeout(WAIT) }).then(r => r.ok ? r.json() : null).catch(() => null),
	]);
	if (ms == null) return null;
	const limitation = about?.limitation && typeof about.limitation == 'object' ? about.limitation : {};
	return {
		ms, name: text(about?.name, 80), description: text(about?.description, 400), software: text(about?.software).replace(/^git\+/, ''), version: text(about?.version, 60), contact: text(about?.contact, 120),
		nips: Array.isArray(about?.supported_nips) ? about.supported_nips.filter((n: unknown) => typeof n == 'number').slice(0, 80) : [],
		limits: LIMITS.flatMap(([key, label]): [string, string][] => {
			const value = limitation[key];
			if (value === undefined || value === null || value === 0) return [];
			return [[label, typeof value == 'boolean' ? value ? 'Yes' : 'No' : Number(value).toLocaleString('en')]];
		}),
	};
};

/** Sends a filter and gathers what comes back until the relay says that is all. */
const askRelay = (url: string, filter: Record<string, unknown>, onEvent: (count: number) => void): Promise<Answer> => new Promise(resolve => {
	const start = performance.now();
	const events: NostrEvent[] = [];
	const finish = (end: Answer['end'], reason = ''): void => { clearTimeout(timer); try { socket?.close(); } catch { /* closed */ } resolve({ events, ms: Math.round(performance.now() - start), end, reason }); };
	const timer = setTimeout(() => finish('timeout'), WAIT);
	let socket: WebSocket | undefined;
	try { socket = new WebSocket(url); } catch { finish('unreachable'); return; }
	socket.addEventListener('open', () => socket?.send(JSON.stringify(['REQ', 'tools', filter])));
	socket.addEventListener('error', () => finish('unreachable'));
	socket.addEventListener('message', message => {
		let data: unknown;
		try { data = JSON.parse(String(message.data)); } catch { return; }
		if (!Array.isArray(data) || data[1] != 'tools') return;
		if (data[0] == 'EVENT' && data[2] && typeof data[2] == 'object') { events.push(data[2] as NostrEvent); onEvent(events.length); }
		if (data[0] == 'EOSE') finish('eose');
		if (data[0] == 'CLOSED') finish('closed', text(data[2]));
	});
});

/** Sends a signed event and tells what the relay said. */
const sendEvent = (url: string, event: NostrEvent): Promise<{ ok: boolean, said: string }> => new Promise(resolve => {
	const finish = (ok: boolean, said: string): void => { clearTimeout(timer); try { socket?.close(); } catch { /* closed */ } resolve({ ok, said }); };
	const timer = setTimeout(() => finish(false, 'It did not answer.'), WAIT);
	let socket: WebSocket | undefined;
	try { socket = new WebSocket(url); } catch { finish(false, 'It could not be reached.'); return; }
	socket.addEventListener('open', () => socket?.send(JSON.stringify(['EVENT', event])));
	socket.addEventListener('error', () => finish(false, 'It could not be reached.'));
	socket.addEventListener('message', message => {
		try {
			const data = JSON.parse(String(message.data));
			if (Array.isArray(data) && data[0] == 'OK' && data[1] == event.id) finish(data[2] == true, text(data[3]));
		} catch { /* not for us */ }
	});
});

export { askRelay, lookAtRelay, readFilter, relayUrl, sendEvent };
export type { Answer, RelayCard };
