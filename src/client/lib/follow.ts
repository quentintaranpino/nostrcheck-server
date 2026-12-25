/**
 * Following and unfollowing a key. In Nostr the whole contact list (kind 3) is
 * one event that replaces the one before, so a change made on an old or missing
 * list would drop everyone else. Hence: the list is read again from the
 * viewer's own relays right before each change, its signature is checked, only
 * one entry changes, and without enough answers nothing is published.
 */
import { DEFAULT_RELAYS, ask, now, publish, signEvent, type NostrEvent } from './nostr.js';
import { fetchRelayList } from './relay-list.js';

interface ContactList { event: NostrEvent | null; relays: string[]; sure: boolean }

const follows = (event: NostrEvent | null, target: string): boolean => !!event?.tags.some(t => t[0] == 'p' && t[1] == target);

/** The list with one key more or less; every other tag and the content stay as they were. */
const changeList = (event: NostrEvent | null, target: string, on: boolean): { tags: string[][], content: string } => {
	const others = (event?.tags || []).filter(t => !(t[0] == 'p' && t[1] == target));
	const tags = !on ? others : follows(event, target) ? event?.tags || [] : [...others, ['p', target]];
	return { tags, content: event?.content || '' };
};

// The last one published from this page: relays can take a while to serve it.
let latest: NostrEvent | null = null;

/** The newest valid contact list of a key, and whether enough relays answered to trust it. */
const readList = async (viewer: string, serverRelay: string): Promise<ContactList> => {
	const usual = [...new Set([...(serverRelay ? [serverRelay] : []), ...DEFAULT_RELAYS])];
	const own = (await fetchRelayList(viewer, usual)).relays.filter(r => r.write).map(r => r.url).slice(0, 10);
	const relays = [...new Set([...own, ...usual])];
	const answers = await Promise.all(relays.map(async url => ({ url, ...await ask(url, { kinds: [3], authors: [viewer], limit: 1 }) })));
	const { verifyEvent } = await import('nostr-tools/pure');
	const found = [...answers.flatMap(a => a.events), ...(latest ? [latest] : [])]
		.filter(e => e.kind == 3 && e.pubkey == viewer && e.created_at <= now() + 600)
		.sort((a, b) => b.created_at - a.created_at);
	const event = found.find(e => { try { return verifyEvent(e as Parameters<typeof verifyEvent>[0]); } catch { return false; } }) || null;
	const answered = answers.filter(a => a.answered).map(a => a.url);
	// One of the relays the viewer writes to has to be among those that answered.
	const sure = answered.length >= 2 && (own.length == 0 || own.some(url => answered.includes(url)));
	return { event, relays, sure };
};

/**
 * Publishes the viewer's list with `target` added or removed. `start` allows
 * creating a first list, once the viewer has said they have none.
 * Resolves to the problem, or '' when a relay took it.
 */
const setFollow = async (viewer: string, target: string, on: boolean, serverRelay: string, start: () => Promise<boolean>): Promise<string> => {
	const { event, relays, sure } = await readList(viewer, serverRelay);
	if (!sure) return 'Your relays did not answer, so your follow list was left as it is. Try again in a moment.';
	if (follows(event, target) == on) return '';
	if (!event && !await start()) return 'Nothing was changed.';
	const signed = await signEvent({ kind: 3, ...changeList(event, target, on), created_at: Math.max(now(), (event?.created_at || 0) + 1) }, viewer, '');
	if (!await publish(relays, signed)) return 'No relay accepted the change. Your follow list is as it was.';
	latest = signed;
	return '';
};

export { changeList, follows, readList, setFollow };
