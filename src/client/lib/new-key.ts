/**
 * A Nostr key made in the page, for whoever registers without one. It is only
 * in memory: never stored, and never sent anywhere.
 */
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { decode, npubEncode, nsecEncode } from 'nostr-tools/nip19';
import { STARTER_RELAYS, normRelay, type NostrEvent } from './nostr.js';

interface Template { kind: number; tags: string[][]; content: string; created_at?: number }
interface OwnKey { pubkey: string; npub: string; nsec: () => string; sign: (template: Template) => NostrEvent; protect: (password: string) => Promise<string>; wipe: () => void }

const fromSecret = (secret: Uint8Array): OwnKey => {
	const pubkey = getPublicKey(secret);
	return {
		pubkey,
		npub: npubEncode(pubkey),
		nsec: () => nsecEncode(secret),
		sign: template => finalizeEvent({ created_at: Math.floor(Date.now() / 1000), ...template }, secret) as NostrEvent,
		// NIP-49, what Nostr apps read as ncryptsec. 0x01: the key was never handled without protection.
		protect: async password => (await import('nostr-tools/nip49')).encrypt(secret, password, 16, 0x01),
		wipe: () => { secret.fill(0); },
	};
};

const makeKey = (): OwnKey => fromSecret(generateSecretKey());

const keyFromNsec = (nsec: string): OwnKey | null => {
	try { const read = decode(nsec); return read.type == 'nsec' ? fromSecret(read.data) : null; } catch { return null; }
};

/** A profile they already have, with its address and nothing else changed. */
const withAddress = (profile: NostrEvent, address: string): Template => {
	let content: object = {};
	try { content = JSON.parse(profile.content); } catch { /* not a profile */ }
	return { kind: 0, tags: profile.tags, content: JSON.stringify({ ...content, nip05: address }), created_at: Math.max(Math.floor(Date.now() / 1000), profile.created_at + 1) };
};

/** The first profile of an account. Its address only once it works: apps look it up. */
const firstProfile = (name: string, address: string): Template => ({ kind: 0, tags: [], content: JSON.stringify({ name, ...(address ? { nip05: address } : {}) }) });

/** Where to find it (NIP-65), where to write to it in private (NIP-17) and where its files are (BUD-03), with the relay and the file hosting of this server. */
const firstLists = (ours: string, files: string): Template[] => {
	const own = ours ? [normRelay(ours)] : [];
	const relays = [...new Set([...own, ...STARTER_RELAYS])];
	// Few inbox relays, as NIP-17 asks: every message goes to all of them.
	const inbox = [...new Set([...own, 'wss://nos.lol', 'wss://relay.primal.net'])];
	return [
		{ kind: 10002, tags: relays.map(url => ['r', url]), content: '' },
		{ kind: 10050, tags: inbox.map(url => ['relay', url]), content: '' },
		...(files ? [{ kind: 10063, tags: [['server', files]], content: '' }] : []),
	];
};

export type { OwnKey };
export { firstLists, firstProfile, keyFromNsec, makeKey, withAddress };
