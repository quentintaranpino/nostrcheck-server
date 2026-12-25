import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { npubEncode } from 'nostr-tools/nip19';
import { checkEvent } from '../src/client/lib/event-check.js';
import { detectAndConvert } from '../src/client/lib/keyconvert.js';

const event = () => finalizeEvent({ kind: 1, created_at: 1700000000, tags: [], content: 'hello' }, generateSecretKey());

describe('checkEvent', () => {
	it('takes a signed event, alone or inside a relay message', () => {
		expect(checkEvent(JSON.stringify(event()))).toMatchObject({ state: 'checked', intact: true, signed: true, kind: 1 });
		expect(checkEvent(JSON.stringify(['EVENT', 'sub', event()]))).toMatchObject({ state: 'checked', intact: true, signed: true });
	});
	it('tells a changed event from one signed by somebody else', () => {
		expect(checkEvent(JSON.stringify({ ...event(), content: 'bye' }))).toMatchObject({ intact: false, signed: false });
		expect(checkEvent(JSON.stringify({ ...event(), sig: event().sig }))).toMatchObject({ intact: true, signed: false });
	});
	it('says what is wrong with anything else', () => {
		expect(checkEvent('{"id":')).toMatchObject({ state: 'unreadable' });
		expect(checkEvent('[1,2]')).toMatchObject({ state: 'unreadable' });
		expect(checkEvent('{"id":"a"}')).toMatchObject({ state: 'unreadable', message: expect.stringContaining('pubkey') });
	});
});

describe('keys as they travel', () => {
	it('reads them after nostr: and at the end of a link', () => {
		const hex = getPublicKey(generateSecretKey());
		const npub = npubEncode(hex);
		for (const text of [npub, `nostr:${npub}`, `https://njump.me/${npub}`, `https://primal.net/p/${npub}?x=1`]) expect(detectAndConvert(text), text).toMatchObject({ type: 'npub', pubkey: hex });
		expect(detectAndConvert(`see ${npub}`).type).toBe('unknown');
	});
});
