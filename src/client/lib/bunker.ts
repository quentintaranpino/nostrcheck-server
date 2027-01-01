/**
 * Signing with a bunker (NIP-46): an app or a server that holds the key and signs what
 * it is asked through a relay. The key never gets here. What stays, until they sign
 * out, is a key made for this browser that can only ask.
 */
import { BunkerSigner, createNostrConnectURI, queryBunkerProfile } from 'nostr-tools/nip46';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { bytesToHex, hexToBytes } from 'nostr-tools/utils';
import { approvalPage, readBunker, type Bunker } from './bunker-link.js';
import { keepSealed, readSealed } from './sealed.js';
import { wakingPool } from './waking-pool.js';

interface Kept { client: string; pubkey: string; relays: string[] }
interface Connected {
	getPublicKey: () => Promise<string>;
	signEvent: (event: object) => Promise<object>;
	/** Keeps it for the next pages. False when this browser can't. */
	keep: () => Promise<boolean>;
	close: () => void;
}

const DRAWER = 'nostr-bunker';
// Somebody may have to take the phone and approve it.
const ANSWER_SECONDS = 90;
// Signing in and uploading files. The rest it asks them about.
const ALLOWED = ['get_public_key', 'sign_event:27235', 'sign_event:24242'];

const inTime = <T>(work: Promise<T>): Promise<T> => new Promise((resolve, reject) => {
	// Only what they see: in the app that signs, this page is asleep.
	let left = ANSWER_SECONDS;
	const timer = window.setInterval(() => {
		if (document.visibilityState == 'visible' && --left <= 0) reject(new Error('Your bunker did not answer. Look if it is waiting for you to approve it.'));
	}, 1000);
	work.then(resolve, error => reject(error instanceof AggregateError ? new Error('The relays of your bunker could not be reached.') : error instanceof Error ? error : new Error(`Your bunker said no: ${String(error).slice(0, 200)}`)))
		.finally(() => clearInterval(timer));
});

const wrap = (bunker: BunkerSigner, client: Uint8Array): Connected => {
	let pubkey = '';
	const getKey = async (): Promise<string> => {
		if (!pubkey) pubkey = (await inTime(bunker.getPublicKey())).toLowerCase();
		if (!/^[0-9a-f]{64}$/.test(pubkey)) throw new Error('Your bunker did not say which key it signs with.');
		return pubkey;
	};
	return {
		getPublicKey: getKey,
		signEvent: async event => {
			const signed = await inTime(bunker.signEvent(event as Parameters<BunkerSigner['signEvent']>[0]));
			if (signed.pubkey != await getKey()) throw new Error('Your bunker signed with another key.');
			return signed;
		},
		keep: async () => keepSealed(DRAWER, await getKey(), JSON.stringify({ client: bytesToHex(client), pubkey: bunker.bp.pubkey, relays: bunker.bp.relays } satisfies Kept)),
		close: () => { bunker.close().catch(() => undefined); },
	};
};

const settings = (onApprove: (url: string) => void) => ({ pool: wakingPool(), onauth: (url: string): void => { const page = approvalPage(url); if (page) onApprove(page); } });

/**
 * Connects with what they paste, a bunker:// link or an address like name@domain.
 * @param onApprove - Called with the page where the bunker asks them to say yes.
 */
const connectBunker = async (text: string, onApprove: (url: string) => void): Promise<Connected> => {
	const typed = text.trim();
	const found: Bunker | null = readBunker(typed) || (/^[^\s@/:]+@[^\s@/:]+\.[^\s@/:]+$/.test(typed) ? await queryBunkerProfile(typed) : null);
	if (!found) throw new Error('That is not the link of a bunker. It starts with bunker://');
	if (!found.relays.length) throw new Error('That link has no relay to talk to the bunker. Copy a new one.');
	const client = generateSecretKey();
	const bunker = BunkerSigner.fromBunker(client, found, settings(onApprove));
	try { await inTime(bunker.connect()); } catch (error) { bunker.close().catch(() => undefined); throw error; }
	return wrap(bunker, client);
};

/**
 * The other way round: a code their app scans, and it comes to us.
 * @param relays - Where we wait for it.
 * @param name - What the app shows, the name of this site.
 * @returns The link of the code, and the connection once the app has read it.
 */
const inviteBunker = (relays: string[], name: string, signal: AbortSignal, onApprove: (url: string) => void): { link: string, connected: Promise<Connected> } => {
	const client = generateSecretKey();
	const secret = bytesToHex(generateSecretKey()).slice(0, 32);
	const link = createNostrConnectURI({ clientPubkey: getPublicKey(client), relays, secret, perms: ALLOWED, name, url: location.origin });
	return { link, connected: BunkerSigner.fromURI(client, link, settings(onApprove), signal).then(bunker => wrap(bunker, client)) };
};

/** The bunker of this key, when it stayed in this browser. Nothing is sent until something has to be signed. */
const keptBunker = async (pubkey: string): Promise<Connected | null> => {
	const text = await readSealed(DRAWER, pubkey);
	if (!text) return null;
	try {
		const kept = JSON.parse(text) as Kept;
		const client = hexToBytes(kept.client);
		const signer = wrap(BunkerSigner.fromBunker(client, { pubkey: kept.pubkey, relays: kept.relays, secret: null }, settings(url => { window.open(url, '_blank', 'noopener'); })), client);
		return { ...signer, getPublicKey: async () => pubkey };
	} catch { return null; }
};

export type { Connected };
export { connectBunker, inviteBunker, keptBunker };
