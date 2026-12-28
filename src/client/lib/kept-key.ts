/**
 * The key made while registering, kept in this browser until its account signs
 * out: whoever starts from nothing has no app or extension with it yet. It is
 * encrypted with a key the browser uses but never gives out, so what is on the
 * disk is of no use elsewhere. Our server never gets it.
 */
import type { OwnKey } from './new-key.js';

interface Kept { pubkey: string; lock: CryptoKey; iv: Uint8Array<ArrayBuffer>; box: ArrayBuffer }

const STORE = 'keys';

const open = (): Promise<IDBDatabase> => new Promise((resolve, reject) => {
	const asked = indexedDB.open('nostr-key', 1);
	asked.onupgradeneeded = () => { asked.result.createObjectStore(STORE, { keyPath: 'pubkey' }); };
	asked.onsuccess = () => resolve(asked.result);
	asked.onerror = () => reject(asked.error);
});

const run = async <T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
	const db = await open();
	try {
		return await new Promise<T>((resolve, reject) => {
			const change = db.transaction(STORE, mode);
			const asked = work(change.objectStore(STORE));
			change.oncomplete = () => resolve(asked.result);
			change.onerror = change.onabort = () => reject(change.error);
		});
	} finally { db.close(); }
};

/** False when this browser can't: no HTTPS, or a private window without storage. */
const keepKey = async (key: OwnKey): Promise<boolean> => {
	try {
		const lock = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const box = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, lock, new TextEncoder().encode(key.nsec()));
		await run('readwrite', store => store.put({ pubkey: key.pubkey, lock, iv, box } satisfies Kept));
		// Safari and Chrome may empty what a site stores. Firefox would ask them about it, and doesn't.
		if (!/firefox/i.test(navigator.userAgent)) navigator.storage?.persist?.().catch(() => undefined);
		return true;
	} catch { return false; }
};

const keptKey = async (pubkey: string): Promise<OwnKey | null> => {
	try {
		const kept = await run<Kept | undefined>('readonly', store => store.get(pubkey));
		if (!kept) return null;
		const nsec = new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: kept.iv }, kept.lock, kept.box));
		const key = (await import('./new-key.js')).keyFromNsec(nsec);
		return key?.pubkey == pubkey ? key : null;
	} catch { return null; }
};

/** The public keys of the ones here. */
const keptKeys = async (): Promise<string[]> => {
	try { return (await run('readonly', store => store.getAllKeys())).map(String); } catch { return []; }
};

const forgetKey = async (pubkey: string): Promise<boolean> => {
	try { await run('readwrite', store => store.delete(pubkey)); return true; } catch { return false; }
};

export { forgetKey, keepKey, keptKey, keptKeys };
