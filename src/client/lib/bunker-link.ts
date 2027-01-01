/** The text of a bunker, as it is pasted (NIP-46). Apart from bunker.ts, so it can be tested alone. */
interface Bunker { pubkey: string; relays: string[]; secret: string | null }

const MOST_RELAYS = 5;

/** A bunker:// link, or null when it isn't one. Only the relays that can be used stay. */
const readBunker = (text: string): Bunker | null => {
	const match = /^bunker:\/\/([0-9a-f]{64})\/?(?:\?(.*))?$/i.exec(text.trim());
	if (!match) return null;
	const asked = new URLSearchParams(match[2] || '');
	const relays = asked.getAll('relay').map(url => url.trim()).filter(url => /^wss?:\/\/[^\s/]/i.test(url));
	return { pubkey: match[1].toLowerCase(), relays: [...new Set(relays)].slice(0, MOST_RELAYS), secret: asked.get('secret') };
};

/** Where the bunker asks to approve something, if it is a page that can be opened. */
const approvalPage = (url: string): string => {
	try { return new URL(url).protocol == 'https:' ? new URL(url).href : ''; } catch { return ''; }
};

export type { Bunker };
export { approvalPage, readBunker };
