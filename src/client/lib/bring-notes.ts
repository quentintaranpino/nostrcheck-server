/**
 * Bringing a person's notes to this server's relay (/account/relays), from
 * their other relays or from a file downloaded before. The browser reads them
 * page by page and hands them to POST /api/v2/account/events in batches; the
 * server never connects anywhere. Running it again is safe: what is here
 * already is only counted.
 *
 * Markup inside `root`: [data-bn-start], [data-bn-file] (an <input>),
 * [data-bn-stop], [data-bn-progress], [data-bn-count], [data-bn-list] (a <ul>
 * with a row per relay) and [data-bn-state], the line that is read aloud.
 */
import { Halt, add, pause, plural, reasonText, retryAfter } from './bring.js';
import { el } from './dom.js';
import { hostKey } from './nostr-lists.js';
import type { NostrEvent } from './nostr.js';
import { readLatest } from './replaceable.js';

// What the server takes at once: 500 events or 2 MB.
const BATCH_EVENTS = 500;
const BATCH_BYTES = 1800000;
const PAGE = 500;
// A relay that says nothing for this long has stopped answering.
const QUIET_MS = 15000;
const RETRY_SECONDS = 2;

interface Totals { found: number; stored: number; already: number; refused: Map<string, number> }
interface Answer { stored: number; already: number; refused: { reason: string, count: number }[]; later: string[]; wait: number }

// ── Out of the other relays ─────────────────────────────────
type Ending = 'done' | 'down' | 'cut' | 'refused';

/**
 * Everything a key has published on a relay, newest first, one page after
 * another on one connection.
 * @param take - Gets each page; the next one waits for it.
 * @returns done; down (never answered); cut (stopped half way); refused (asks for membership or a login).
 */
const readHistory = async (url: string, author: string, take: (events: NostrEvent[]) => Promise<void>, signal: AbortSignal, retrySeconds = RETRY_SECONDS): Promise<Ending> => {
	let socket: WebSocket | null = null;
	const close = (): void => { try { socket?.close(); } catch { /* closed */ } socket = null; };

	const page = (until: number | undefined): Promise<{ events: NostrEvent[], end: 'eose' | 'closed' | 'lost' }> => new Promise(resolve => {
		const events: NostrEvent[] = [];
		const sub = 'nc' + Math.random().toString(36).slice(2, 8);
		let timer: ReturnType<typeof setTimeout>;
		let ended = false;
		const finish = (end: 'eose' | 'closed' | 'lost'): void => {
			if (ended) return;
			ended = true;
			clearTimeout(timer);
			signal.removeEventListener('abort', lost);
			if (end == 'eose') { try { socket?.send(JSON.stringify(['CLOSE', sub])); } catch { /* closed */ } } else close();
			resolve({ events, end });
		};
		const lost = (): void => finish('lost');
		const alive = (): void => { clearTimeout(timer); timer = setTimeout(lost, QUIET_MS); };
		const ask = (): void => socket?.send(JSON.stringify(['REQ', sub, { authors: [author], limit: PAGE, ...(until == undefined ? {} : { until }) }]));
		alive();
		signal.addEventListener('abort', lost, { once: true });
		const fresh = !socket || socket.readyState > 1;
		if (fresh) { try { socket = new WebSocket(url); } catch { finish('lost'); return; } }
		const current = socket as unknown as WebSocket;
		if (fresh) current.addEventListener('open', () => { if (socket == current) ask(); });
		// The handlers of the page before are replaced: one page at a time.
		current.onerror = lost;
		current.onclose = lost;
		current.onmessage = message => {
			let data: unknown;
			try { data = JSON.parse(String(message.data)); } catch { return; }
			if (!Array.isArray(data) || data[1] != sub) return;
			alive();
			if (data[0] == 'EVENT' && data[2] && typeof data[2] == 'object') events.push(data[2] as NostrEvent);
			else if (data[0] == 'EOSE') finish('eose');
			else if (data[0] == 'CLOSED') finish(/^(auth-required|restricted|blocked)/.test(String(data[2])) ? 'closed' : 'lost');
		};
		if (!fresh) try { ask(); } catch { lost(); }
	});

	let until: number | undefined;
	// What the page before already gave of the second this one starts at.
	let edge = new Set<string>();
	let failed = 0;
	let answered = false;
	try {
		while (!signal.aborted) {
			const { events, end } = await page(until);
			if (signal.aborted) break;
			if (end == 'closed') return answered ? 'cut' : 'refused';
			if (end == 'lost') {
				if (++failed > 2) return answered ? 'cut' : 'down';
				await pause(retrySeconds * failed, signal);
				continue;
			}
			failed = 0;
			answered = true;
			// A relay that ignores `until` would send the same page for ever.
			const own = events.filter(event => event.pubkey == author && Number.isInteger(event.created_at) && (until == undefined || event.created_at <= until));
			if (own.length == 0) return 'done';
			const fresh = own.filter(event => !edge.has(event.id));
			if (fresh.length > 0) await take(fresh);
			const oldest = own.reduce((min, event) => Math.min(min, event.created_at), Infinity);
			edge = new Set(own.filter(event => event.created_at == oldest).map(event => event.id));
			// The same second again, in case the page was cut in the middle of it; then the one before.
			until = until != undefined && oldest >= until ? until - 1 : oldest;
		}
		return 'cut';
	} finally { close(); }
};

// ── Out of a file ───────────────────────────────────────────
/** What a file holds: one event per line, or a JSON array. Null for a line that isn't JSON. */
const fileEvents = async function* (file: Blob): AsyncGenerator<unknown> {
	const parse = (line: string): unknown => { try { return JSON.parse(line); } catch { return null; } };
	if ((await file.slice(0, 64).text()).replace(/^\uFEFF/, '').trimStart().startsWith('[')) {
		const list = parse((await file.text()).replace(/^\uFEFF/, ''));
		if (Array.isArray(list)) { yield* list; return; }
	}
	const reader = file.stream().getReader();
	const decoder = new TextDecoder();
	let rest = '';
	for (;;) {
		const { done, value } = await reader.read();
		rest += done ? decoder.decode() : decoder.decode(value, { stream: true });
		const lines = rest.split('\n');
		rest = done ? '' : lines.pop() || '';
		for (const line of lines) if (line.trim()) yield parse(line);
		if (done) return;
	}
};

// ── Into this relay ─────────────────────────────────────────
/**
 * Collects events, each one once, and sends them in batches. `add` waits while a
 * batch is on its way, so whoever reads never gets far ahead.
 */
const createSender = (author: string, send: (lines: string[]) => Promise<Answer>, signal: AbortSignal, onChange: (totals: Totals) => void) => {
	const totals: Totals = { found: 0, stored: 0, already: 0, refused: new Map() };
	const seen = new Set<string>();
	let queue: { id: string, line: string, size: number }[] = [];
	let queued = 0;
	let chain: Promise<void> = Promise.resolve();

	const sendBatch = async (): Promise<void> => {
		let count = 0;
		for (let size = 0; count < queue.length && count < BATCH_EVENTS && (count == 0 || size + queue[count].size <= BATCH_BYTES); count++) size += queue[count].size;
		let batch = queue.slice(0, count);
		queue = queue.slice(count);
		queued = queue.reduce((sum, item) => sum + item.size, 0);
		for (let stuck = 0; batch.length > 0 && !signal.aborted;) {
			const answer = await send(batch.map(item => item.line));
			totals.stored += answer.stored;
			totals.already += answer.already;
			for (const { reason, count } of answer.refused) add(totals.refused, reason, count);
			onChange(totals);
			const later = new Set(answer.later);
			stuck = later.size < batch.length ? 0 : stuck + 1;
			batch = batch.filter(item => later.has(item.id));
			if (stuck > 5) { add(totals.refused, 'This relay was too busy, bring them again later', batch.length); onChange(totals); return; }
			if (batch.length > 0 && answer.wait > 0) await pause(answer.wait, signal);
		}
	};
	const flush = (all: boolean): Promise<void> => {
		chain = chain.then(async () => { while (!signal.aborted && queue.length > 0 && (all || queue.length >= BATCH_EVENTS || queued >= BATCH_BYTES)) await sendBatch(); });
		return chain;
	};

	return {
		totals,
		/** How many of them had not been seen before. */
		add: async (events: unknown[]): Promise<number> => {
			let fresh = 0;
			for (const item of events) {
				const e = item as NostrEvent | null;
				if (!e || typeof e != 'object' || typeof e.id != 'string' || typeof e.sig != 'string') { add(totals.refused, 'They are not Nostr events'); continue; }
				if (seen.has(e.id)) continue;
				seen.add(e.id);
				if (e.pubkey != author) { add(totals.refused, 'Signed by another key'); continue; }
				// Kinds nobody stores.
				if (e.kind >= 20000 && e.kind < 30000) continue;
				const line = JSON.stringify({ id: e.id, pubkey: e.pubkey, created_at: e.created_at, kind: e.kind, tags: e.tags, content: e.content, sig: e.sig });
				const size = new TextEncoder().encode(line).length + 1;
				totals.found++;
				fresh++;
				if (size > BATCH_BYTES) { add(totals.refused, 'Too big for this relay'); continue; }
				queue.push({ id: e.id, line, size });
				queued += size;
			}
			onChange(totals);
			await flush(false);
			return fresh;
		},
		finish: (): Promise<void> => flush(true),
	};
};

/** Sends one batch, waiting its turn when the server asks for it. */
const postNotes = async (lines: string[], signal: AbortSignal, waiting: (left: number) => void = () => undefined, retrySeconds = 5): Promise<Answer> => {
	for (let lost = 0; ;) {
		let response: Response;
		try {
			response = await fetch('/api/v2/account/events', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/x-ndjson' }, body: lines.join('\n'), signal });
		} catch {
			if (signal.aborted) throw new Halt('Stopped.');
			if (++lost > 3) throw new Halt('The connection with this server was lost.');
			await pause(retrySeconds * lost, signal);
			continue;
		}
		if (response.status == 429 || response.status == 503) {
			if (!await pause(retryAfter(response), signal, waiting)) throw new Halt('Stopped.');
			waiting(0);
			continue;
		}
		const data = await response.json().catch(() => ({}));
		if (response.ok && data.status == 'success') return data as Answer;
		if (response.status == 401) throw new Halt('Your session has ended. Sign in again to go on.');
		throw new Halt(data.message ? `${data.message}.` : `This server answered ${response.status}.`);
	}
};

// ── The page ────────────────────────────────────────────────
const ENDINGS: Record<Ending, string> = {
	done: 'all read',
	down: 'did not answer',
	cut: 'stopped answering half way',
	refused: 'only lets its members read it',
};

const mountBringNotes = (root: HTMLElement, options: { pubkey: string, ours: string[], readRelays: () => string[] }): void => {
	const $ = <T extends HTMLElement = HTMLElement>(name: string): T | null => root.querySelector<T>(`[data-bn-${name}]`);
	const start = $<HTMLButtonElement>('start'), file = $<HTMLInputElement>('file'), stop = $<HTMLButtonElement>('stop'), progress = $('progress'), count = $('count'), list = $('list'), state = $('state');
	if (!start || !file || !stop || !progress || !count || !list || !state) return;
	let running: AbortController | null = null;

	const run = async (work: (sender: ReturnType<typeof createSender>, signal: AbortSignal) => Promise<string>): Promise<void> => {
		if (running) return;
		const control = running = new AbortController();
		start.disabled = file.disabled = true;
		stop.hidden = progress.hidden = false;
		stop.focus();
		list.replaceChildren();
		count.textContent = '';
		const sender = createSender(options.pubkey, lines => postNotes(lines, control.signal, left => { state.textContent = left ? 'This server is busy. It goes on in a moment, keep this page open.' : 'Going on. Keep this page open.'; }), control.signal, totals => {
			count.textContent = `${plural(totals.found, 'note', 'notes')} found, ${totals.stored.toLocaleString('en')} brought, ${totals.already.toLocaleString('en')} already here.`;
		});
		let ending = '';
		try {
			ending = await work(sender, control.signal);
			await sender.finish();
			if (control.signal.aborted) ending = 'Stopped. Start again whenever you want: it only brings what is missing.';
		} catch (error) {
			ending = control.signal.aborted ? 'Stopped. Start again whenever you want: it only brings what is missing.' : `${error instanceof Error ? error.message : 'Something failed.'} What was brought stays here, start again to go on.`;
			control.abort();
		}
		const { stored, already, refused } = sender.totals;
		const left = [...refused.values()].reduce((sum, n) => sum + n, 0);
		count.textContent = '';
		state.textContent = [
			`${plural(stored, 'note', 'notes')} brought, ${already.toLocaleString('en')} already here.`,
			left ? `${left.toLocaleString('en')} left out: ${reasonText(refused)}` : '',
			ending,
		].filter(Boolean).join(' ');
		const focused = document.activeElement == stop;
		progress.hidden = stop.hidden = true;
		start.disabled = file.disabled = false;
		file.value = '';
		if (focused) start.focus();
		running = null;
	};

	start.addEventListener('click', () => run(async (sender, signal) => {
		state.textContent = 'Looking for your relays…';
		const { relays } = await readLatest(options.pubkey, [10002], options.readRelays());
		// This server under any of its names, and what the browser can't open from a secure page.
		const own = [...options.ours, location.origin].map(hostKey);
		const urls = relays.filter(url => !own.includes(hostKey(url)) && (location.protocol != 'https:' || url.startsWith('wss:')));
		if (urls.length == 0) return 'You have no other relays to read from.';
		state.textContent = `Reading ${plural(urls.length, 'relay', 'relays')}. Keep this page open.`;
		let missed = 0;
		await Promise.all(urls.map(async url => {
			const row = el('li', 'nc-sl');
			const what = el('div', 'nc-sl-what');
			const says = el('span', '', 'Reading…');
			what.append(el('b', '', url.replace(/^wss?:\/\//, '')), says);
			row.append(what);
			list.append(row);
			let read = 0;
			const end = await readHistory(url, options.pubkey, async events => {
				read += events.length;
				says.textContent = `Reading… ${plural(read, 'note', 'notes')}`;
				await sender.add(events);
			}, signal);
			if (end != 'done' && !signal.aborted) missed++;
			says.textContent = signal.aborted ? 'Stopped' : (read || end == 'done' ? `${plural(read, 'note', 'notes')}, ` : '') + ENDINGS[end];
		}));
		return missed ? `${plural(missed, 'relay', 'relays')} could not be read to the end: start again later to bring what is only there.` : 'Everything your relays keep was read.';
	}));

	file.addEventListener('change', () => {
		const picked = file.files?.[0];
		if (!picked) return;
		run(async (sender, signal) => {
			state.textContent = `Reading ${picked.name}. Keep this page open.`;
			let some: unknown[] = [];
			for await (const event of fileEvents(picked)) {
				if (signal.aborted) break;
				some.push(event);
				if (some.length >= 200) { await sender.add(some); some = []; }
			}
			if (!signal.aborted) await sender.add(some);
			return 'The whole file was read.';
		});
	});
	stop.addEventListener('click', () => running?.abort());
};

export { createSender, fileEvents, mountBringNotes, postNotes, readHistory };
