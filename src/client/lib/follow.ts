/**
 * Following and unfollowing a key: one entry of the contact list (kind 3)
 * changes and the rest stays, see replaceable.ts.
 */
import { DEFAULT_RELAYS, type NostrEvent } from './nostr.js';
import { publishNext, readLatest, type Current } from './replaceable.js';

interface ContactList extends Current { event: NostrEvent | null }

const follows = (event: NostrEvent | null, target: string): boolean => !!event?.tags.some(t => t[0] == 'p' && t[1] == target);

/** The list with one key more or less; every other tag and the content stay as they were. */
const changeList = (event: NostrEvent | null, target: string, on: boolean): { tags: string[][], content: string } => {
	const others = (event?.tags || []).filter(t => !(t[0] == 'p' && t[1] == target));
	const tags = !on ? others : follows(event, target) ? event?.tags || [] : [...others, ['p', target]];
	return { tags, content: event?.content || '' };
};

/** The newest contact list of a key, and whether enough relays answered to trust it. */
const readList = async (viewer: string, serverRelay: string): Promise<ContactList> => {
	const current = await readLatest(viewer, [3], [...(serverRelay ? [serverRelay] : []), ...DEFAULT_RELAYS]);
	return { ...current, event: current.events.get(3) || null };
};

/**
 * Publishes the viewer's list with `target` added or removed. `start` allows
 * creating a first list, once the viewer has said they have none.
 * Resolves to the problem, or '' when a relay took it.
 */
const setFollow = async (viewer: string, target: string, on: boolean, serverRelay: string, start: () => Promise<boolean>): Promise<string> => {
	const list = await readList(viewer, serverRelay);
	const { event } = list;
	if (!list.sure) return 'Your relays did not answer, so your follow list was left as it is. Try again in a moment.';
	if (follows(event, target) == on) return '';
	if (!event && !await start()) return 'Nothing was changed.';
	if (!await publishNext(viewer, { kind: 3, ...changeList(event, target, on) }, list, '')) return 'No relay accepted the change. Your follow list is as it was.';
	return '';
};

export { changeList, follows, readList, setFollow };
