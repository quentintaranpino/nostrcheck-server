/**
 * The key made while registering, kept in this browser until its account signs
 * out: whoever starts from nothing has no app or extension with it yet.
 */
import type { OwnKey } from './new-key.js';
import { forgetSealed, keepSealed, listSealed, readSealed } from './sealed.js';

const DRAWER = 'nostr-key';

/** False when this browser can't: no HTTPS, or a private window without storage. */
const keepKey = async (key: OwnKey): Promise<boolean> => {
	if (!await keepSealed(DRAWER, key.pubkey, key.nsec())) return false;
	// Safari and Chrome may empty what a site stores. Firefox would ask them about it, and doesn't.
	if (!/firefox/i.test(navigator.userAgent)) navigator.storage?.persist?.().catch(() => undefined);
	return true;
};

const keptKey = async (pubkey: string): Promise<OwnKey | null> => {
	const nsec = await readSealed(DRAWER, pubkey);
	if (!nsec) return null;
	const key = (await import('./new-key.js')).keyFromNsec(nsec);
	return key?.pubkey == pubkey ? key : null;
};

/** The public keys of the ones here. */
const keptKeys = (): Promise<string[]> => listSealed(DRAWER);

const forgetKey = (pubkey: string): Promise<boolean> => forgetSealed(DRAWER, pubkey);

export { forgetKey, keepKey, keptKey, keptKeys };
