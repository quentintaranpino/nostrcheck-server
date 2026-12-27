/**
 * One change to a list or profile a key keeps on Nostr, worked out without
 * touching the rest of it. No network here, so it can be tested.
 */
import { STARTER_RELAYS, normRelay, type NostrEvent } from './nostr.js';

type Next = { tags: string[][], content: string };

/** The host an address belongs to: cdn. and relay. are the same server. */
const hostKey = (address: string): string => {
	try { return new URL(address).host.toLowerCase().replace(/^(cdn|relay)\./, ''); } catch { return ''; }
};

/** False for what only works on this computer or its network: no use to anyone else. */
const isPublicHost = (host: string): boolean => {
	const name = host.toLowerCase().replace(/:\d+$/, '');
	return name.includes('.') && !/(^|\.)(localhost|local|lan|internal|home|test)$/.test(name) && !/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)[\d.]+$/.test(name);
};

const serverUrls = (event?: NostrEvent | null): string[] => (event?.tags || []).filter(t => t[0] == 'server' && /^https?:\/\//i.test(t[1] || '')).map(t => t[1]);
const relayUrls = (event?: NostrEvent | null): string[] => (event?.tags || []).filter(t => t[0] == 'r' && /^wss?:\/\//i.test(t[1] || '')).map(t => t[1]);

/** The media server list (BUD-03) with these servers, in this order. What each one had is kept, and so are the entries that aren't an address. */
const setServers = (event: NostrEvent | null | undefined, urls: string[]): Next => ({
	tags: [...urls.map(url => event?.tags.find(t => t[0] == 'server' && t[1] == url) || ['server', url]), ...(event?.tags || []).filter(t => t[0] != 'server' || !serverUrls(event).includes(t[1]))],
	content: event?.content || '',
});

/** `url` as the first server or the last one; the others keep their order. */
const addServer = (event: NostrEvent | null | undefined, url: string, first: boolean): Next => {
	const others = serverUrls(event).filter(other => hostKey(other) != hostKey(url));
	return setServers(event, first ? [url, ...others] : [...others, url]);
};

/** The relay list (NIP-65) with `url` to read and write. Without a list, the usual relays come along: alone it would hide the person from everyone else. */
const addRelay = (event: NostrEvent | null | undefined, url: string): Next => {
	const others = (event?.tags || []).filter(t => !(t[0] == 'r' && hostKey(t[1]) == hostKey(url)));
	const start = relayUrls(event).length ? [] : STARTER_RELAYS.map(relay => ['r', relay]);
	return { tags: [...others, ...start, ['r', normRelay(url)]], content: event?.content || '' };
};

/** The profile with another address (NIP-05). Null when the current one can't be read. */
const setAddress = (event: NostrEvent | null | undefined, address: string): Next | null => {
	let profile: unknown = {};
	try { profile = event ? JSON.parse(event.content) : {}; } catch { return null; }
	if (!profile || typeof profile != 'object' || Array.isArray(profile)) return null;
	return { tags: event?.tags || [], content: JSON.stringify({ ...profile, nip05: address }) };
};

const readAddress = (event?: NostrEvent | null): string => {
	try { const nip05 = event ? JSON.parse(event.content)?.nip05 : ''; return typeof nip05 == 'string' ? nip05.trim() : ''; } catch { return ''; }
};

export type { Next };
export { addRelay, addServer, hostKey, isPublicHost, readAddress, relayUrls, serverUrls, setAddress, setServers };
