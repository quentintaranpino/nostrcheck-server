/**
 * "Your identity" on the account home: what the key says of itself on Nostr
 * (its address, relays and file servers), next to what this server has for it.
 * Markup: components/account-identity.ejs. The buttons are those of add-to-nostr.ts.
 */
import { hostKey, readAddress, relayUrls, serverUrls } from './nostr-lists.js';
import type { NostrEvent } from './nostr.js';

type Row = 'address' | 'relay' | 'blossom';
/** `value` is what they have now, `note` what to know about it. `ours`: this server is there, nothing to add. */
interface Line { value: string; note: string; ours: boolean }

const plain = (url: string): string => url.replace(/^(https?|wss?):\/\//i, '').replace(/\/+$/, '');
const count = (n: number, one: string): string => `${n} ${one}${n == 1 ? '' : 's'}`;

/** What a row says of the event that holds it. `sure`: enough relays answered to say there is none. */
const describe = (row: Row, event: NostrEvent | undefined, sure: boolean, ours: string): Line => {
	if (!event && !sure) return { value: 'Your relays did not answer', note: 'Reload the page to try again', ours: false };
	if (row == 'address') {
		const address = readAddress(event);
		const same = !!ours && address.toLowerCase() == ours.toLowerCase();
		return { value: address || 'None on your profile', note: ours && !same ? `You also have ${ours}` : '', ours: same };
	}
	const urls = row == 'relay' ? relayUrls(event) : serverUrls(event);
	const here = !!ours && urls.some(url => hostKey(url) == hostKey(ours));
	if (!urls.length) return { value: 'None yet', note: row == 'relay' ? 'Apps don\'t know where to find your notes' : 'Apps don\'t know where to upload your files', ours: false };
	const first = row == 'blossom' ? `Your files go to ${plain(urls[0])}` : '';
	const place = !ours || (row == 'blossom' && hostKey(urls[0]) == hostKey(ours)) ? '' : `${hostKey(ours)} is ${here ? 'one of them' : 'not on your list'}`;
	return { value: count(urls.length, row == 'relay' ? 'relay' : 'server'), note: [first, place].filter(Boolean).join('. '), ours: here };
};

export type { Line, Row };
export { describe };
