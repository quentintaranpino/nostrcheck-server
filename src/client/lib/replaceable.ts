/**
 * Changing what a key holds once on Nostr: the profile (kind 0), who it follows
 * (3), its relays (10002, 10050) and its file servers (10063). Each is one
 * event that replaces the one before, so a change made on an old or missing
 * copy would drop the rest. Hence: the newest copy with a valid signature is
 * read from the key's own relays before a change, and `sure` tells whether
 * enough of them answered to publish over it.
 */
import { hostKey } from './nostr-lists.js';
import { ask, normRelay, now, publish, signEvent, type NostrEvent } from './nostr.js';

interface Current { events: Map<number, NostrEvent>; relays: string[]; sure: boolean }

const NOT_SURE = 'Your relays did not answer, so nothing was changed. Try again in a moment.';

// Published from this page: relays can take a while to serve it.
const sent = new Map<number, NostrEvent>();

const newestValid = async (found: NostrEvent[], kinds: number[], author: string): Promise<Map<number, NostrEvent>> => {
	const { verifyEvent } = await import('nostr-tools/pure');
	const valid = (e: NostrEvent): boolean => { try { return verifyEvent(e as Parameters<typeof verifyEvent>[0]); } catch { return false; } };
	const newest = new Map<number, NostrEvent>();
	for (const event of [...found, ...sent.values()].filter(e => e.pubkey == author && kinds.includes(e.kind) && e.created_at <= now() + 600).sort((a, b) => b.created_at - a.created_at)) {
		if (!newest.has(event.kind) && valid(event)) newest.set(event.kind, event);
	}
	return newest;
};

/** The newest copy of each kind, from the usual relays and the ones the key writes to. */
const readLatest = async (author: string, kinds: number[], usual: string[]): Promise<Current> => {
	const wanted = [...new Set([...kinds, 10002])];
	const read = (urls: string[]) => Promise.all(urls.map(async url => ({ url, ...await ask(url, { kinds: wanted, authors: [author], limit: wanted.length }) })));
	const answers = await read([...new Set(usual)]);
	const list = (await newestValid(answers.flatMap(a => a.events), [10002], author)).get(10002);
	const own = (list?.tags || []).filter(t => t[0] == 'r' && /^wss?:\/\//i.test(t[1] || '') && t[2] != 'read').map(t => normRelay(t[1])).slice(0, 10);
	answers.push(...await read([...new Set(own)].filter(url => !usual.includes(url))));
	const answered = answers.filter(a => a.answered).map(a => a.url);
	const events = await newestValid(answers.flatMap(a => a.events), kinds, author);
	// "There is none" starts a list from nothing, so it needs more relays than one found:
	// nearly all the usual ones, this server aside, and half of the ones the key writes to.
	const ours = typeof location == 'undefined' ? '' : hostKey(location.origin);
	const others = [...new Set(usual)].filter(url => hostKey(url) != ours);
	const count = (urls: string[]): number => urls.filter(url => answered.includes(url)).length;
	const most = count(others) >= Math.max(Math.min(2, others.length), others.length - 1) && count(own) >= own.length / 2;
	// With several down, a key that nobody knew a day ago is a new one, and has nothing to lose.
	const isNew = async (): Promise<boolean> => {
		if (answered.length < 3) return false;
		const older = await Promise.all(answered.map(url => ask(url, { authors: [author], until: now() - 86400, limit: 1 })));
		return older.filter(a => a.answered).length >= 3 && older.every(a => !a.events.some(e => e.pubkey == author));
	};
	const enough = most || (!kinds.every(kind => events.has(kind)) && await isNew());
	return {
		events,
		relays: [...new Set([...own, ...usual])],
		// One of the relays the key writes to has to be among those that answered.
		sure: answered.length >= 2 && (own.length == 0 || own.some(url => answered.includes(url))) && (enough || kinds.every(kind => events.has(kind))),
	};
};

/** Signs and publishes the next version of `template.kind`. Null when no relay took it, or when `wanted` says no once signed. */
const publishNext = async (author: string, template: { kind: number, tags: string[][], content: string }, current: Current, nsec: string, wanted = (): boolean => true): Promise<NostrEvent | null> => {
	const before = current.events.get(template.kind)?.created_at || 0;
	const signed = await signEvent({ ...template, created_at: Math.max(now(), before + 1) }, author, nsec);
	if (!wanted() || !await publish(current.relays, signed)) return null;
	sent.set(template.kind, signed);
	return signed;
};

export type { Current };
export { NOT_SURE, publishNext, readLatest };
