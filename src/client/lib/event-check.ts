/**
 * Whether a Nostr event is what it says: its id is the hash of its contents and
 * its signature is from its author. Pure: nothing leaves the caller.
 */
import { getEventHash, verifyEvent } from 'nostr-tools/pure';

type EventCheck =
	| { state: 'unreadable'; message: string }
	| { state: 'checked'; intact: boolean; signed: boolean; expectedId: string; kind: number; created: number; pubkey: string; content: string; event: Record<string, unknown> };

const REQUIRED = ['id', 'pubkey', 'created_at', 'kind', 'tags', 'content', 'sig'];

/**
 * @param raw - The event as JSON, or a relay message that carries one (["EVENT", "sub", {...}]).
 */
const checkEvent = (raw: string): EventCheck => {
	let event: unknown;
	try {
		event = JSON.parse(raw);
	} catch (e) {
		const at = e instanceof Error ? /position (\d+)/.exec(e.message) : null;
		return { state: 'unreadable', message: `This isn't valid JSON. Paste the whole event, from { to }.${at ? ` It breaks at character ${Number(at[1]) + 1}.` : ''}` };
	}
	if (Array.isArray(event)) event = event.find(item => item != null && typeof item == 'object' && !Array.isArray(item));
	if (event == null || typeof event != 'object') return { state: 'unreadable', message: 'This is JSON, but not a Nostr event. Paste the whole event, from { to }.' };

	const fields = event as Record<string, unknown>;
	const missing = REQUIRED.filter(name => !(name in fields));
	if (missing.length > 0) return { state: 'unreadable', message: `This event has no ${missing.join(', ')}.` };

	// The id is a hash of the event's own contents: another one means it was changed after signing.
	let expectedId = '';
	try { expectedId = getEventHash(fields as never); } catch { /* fields of another type */ }
	let signed = false;
	// Without what the library remembers of an event it has already seen.
	try { signed = verifyEvent({ ...fields } as never); } catch { /* malformed key or signature */ }
	return {
		state: 'checked', expectedId, signed,
		intact: expectedId != '' && expectedId == fields.id,
		kind: Number(fields.kind), created: Number(fields.created_at), pubkey: String(fields.pubkey), content: String(fields.content), event: fields,
	};
};

export { checkEvent };
export type { EventCheck };
