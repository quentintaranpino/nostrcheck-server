/**
 * The relays of a bunker (NIP-46) for a page that falls asleep. On a phone the app that
 * signs takes the screen, the page stops and its connections with it, so the answer went
 * by. Here everything is asked again when the page is back: many relays keep these
 * answers for some minutes.
 */
import type { Filter } from 'nostr-tools';
import { SimplePool, type SubCloser } from 'nostr-tools/pool';

interface Open { relays: string[]; filter: Filter; seen: Set<string>; params: Parameters<SimplePool['subscribe']>[2]; closer?: SubCloser }

const RETRY_MS = 3000;
// For a clock that isn't on time.
const SLACK_SECONDS = 60;

const wakingPool = (): SimplePool => {
	let inner = new SimplePool();
	const open = new Set<Open>();

	const start = (one: Open): void => {
		const mine = inner;
		one.closer = mine.subscribe(one.relays, one.filter, {
			onevent: event => {
				if (!open.has(one) || one.seen.has(event.id)) return;
				one.seen.add(event.id);
				one.params.onevent?.(event);
			},
			onclose: () => { window.setTimeout(() => { if (open.has(one) && inner == mine) start(one); }, RETRY_MS); },
		});
	};
	const wake = (): void => {
		if (document.visibilityState != 'visible') return;
		const before = inner;
		inner = new SimplePool();
		for (const one of open) start(one);
		before.destroy();
	};

	const pool = new SimplePool();
	pool.subscribe = (relays, filter, params) => {
		// Without the limit, or the relay would only tell what comes from now on.
		const kept: Filter = { ...filter, since: Math.floor(Date.now() / 1000) - SLACK_SECONDS };
		delete kept.limit;
		const one: Open = { relays, filter: kept, seen: new Set(), params };
		if (!open.size) document.addEventListener('visibilitychange', wake);
		open.add(one);
		start(one);
		const close = (): void => {
			if (!open.delete(one)) return;
			if (!open.size) document.removeEventListener('visibilitychange', wake);
			one.closer?.close();
		};
		params.abort?.addEventListener('abort', () => { close(); params.onclose?.([]); });
		return { close };
	};
	pool.publish = (relays, event, params) => inner.publish(relays, event, params);
	return pool;
};

export { wakingPool };
