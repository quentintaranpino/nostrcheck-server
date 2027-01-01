/**
 * Secrets kept in this browser, one for each public key. Each is encrypted with a key
 * the browser uses but never gives out, so what is on the disk is of no use elsewhere.
 * Our server never gets any of it.
 */
interface Kept { pubkey: string; lock: CryptoKey; iv: Uint8Array<ArrayBuffer>; box: ArrayBuffer }
// The private keys, and what it takes to ask a bunker.
type Drawer = 'nostr-key' | 'nostr-bunker';

const STORE = 'keys';

const open = (drawer: Drawer): Promise<IDBDatabase> => new Promise((resolve, reject) => {
	const asked = indexedDB.open(drawer, 1);
	asked.onupgradeneeded = () => { asked.result.createObjectStore(STORE, { keyPath: 'pubkey' }); };
	asked.onsuccess = () => resolve(asked.result);
	asked.onerror = () => reject(asked.error);
});

const run = async <T>(drawer: Drawer, mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
	const db = await open(drawer);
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
const keepSealed = async (drawer: Drawer, pubkey: string, secret: string): Promise<boolean> => {
	try {
		const lock = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const box = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, lock, new TextEncoder().encode(secret));
		await run(drawer, 'readwrite', store => store.put({ pubkey, lock, iv, box } satisfies Kept));
		return true;
	} catch { return false; }
};

/** Null without one, or when it can't be read. */
const readSealed = async (drawer: Drawer, pubkey: string): Promise<string | null> => {
	try {
		const kept = await run<Kept | undefined>(drawer, 'readonly', store => store.get(pubkey));
		if (!kept) return null;
		return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: kept.iv }, kept.lock, kept.box));
	} catch { return null; }
};

/** The public keys that have one. */
const listSealed = async (drawer: Drawer): Promise<string[]> => {
	try { return (await run(drawer, 'readonly', store => store.getAllKeys())).map(String); } catch { return []; }
};

const forgetSealed = async (drawer: Drawer, pubkey: string): Promise<boolean> => {
	try { await run(drawer, 'readwrite', store => store.delete(pubkey)); return true; } catch { return false; }
};

export { forgetSealed, keepSealed, listSealed, readSealed };
