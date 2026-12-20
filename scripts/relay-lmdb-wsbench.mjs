// Times the usual REQ shapes against a running relay over its websocket, from the REQ to
// its EOSE, as a client sees them. Meant for a development relay: it sends a few thousand
// REQs in a row, which a production relay would rate-limit.
//
//   node scripts/relay-lmdb-wsbench.mjs [--url ws://127.0.0.1:3000/relay] [--runs 100] [--store data/relay-lmdb]
//
// The ids and authors it asks for are taken from the relay itself with two first REQs.
// With --store every REQ is also run against that LMDB store, through a reader worker as
// the relay would (after a build): that time has no websocket in it, so read it as the
// floor of what serving from the store would take.
import path from 'path';
import { fileURLToPath } from 'url';
import WebSocket from 'ws';
import workerpool from 'workerpool';

const argText = (name, fallback) => {
	const index = process.argv.indexOf(`--${name}`);
	return index > 0 && process.argv[index + 1] != undefined ? process.argv[index + 1] : fallback;
};
const url = argText('url', 'ws://127.0.0.1:3000/relay');
const runs = Number(argText('runs', 100));
const storePath = argText('store', null);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const storePool = storePath ? workerpool.pool(path.join(root, 'dist/lib/relay/workers/storeQuery.js'), { maxWorkers: 1, workerType: 'thread' }) : null;
const storeDir = storePath ? path.resolve(storePath) : null;
const now = Math.floor(Date.now() / 1000);

const socket = new WebSocket(url);
await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });

let pending = null;
let counter = 0;
socket.on('message', data => {
	const message = JSON.parse(data.toString());
	if (pending == null || message[1] != pending.id) return;
	if (message[0] == 'EVENT') pending.events.push(message[2]);
	if (message[0] == 'EOSE' || message[0] == 'CLOSED') {
		const done = pending;
		pending = null;
		socket.send(JSON.stringify(['CLOSE', done.id]));
		done.resolve({ events: done.events, ms: performance.now() - done.started, closed: message[0] == 'CLOSED' ? message[2] : null });
	}
});

const req = filters => new Promise(resolve => {
	pending = { id: `b${++counter}`, events: [], started: performance.now(), resolve };
	socket.send(JSON.stringify(['REQ', pending.id, ...filters]));
});

const pick = list => list[Math.floor(Math.random() * list.length)];
const percentile = (values, p) => values.sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))];

const recent = (await req([{ kinds: [1], limit: 500 }])).events;
if (recent.length == 0) {
	console.error('relay-lmdb-wsbench - The relay returned no kind 1 events to sample from.');
	process.exit(1);
}
const authors = Array.from(new Set(recent.map(event => event.pubkey)));
// Old events are asked author by author: the relay only reaches its archive for selective filters.
const old = [];
for (const author of authors.slice(0, 40)) {
	if (old.length >= 200) break;
	old.push(...(await req([{ authors: [author], kinds: [1], until: now - 86400 * 150, limit: 20 }])).events);
}
const words = ['nostr', 'relay', 'bitcoin', 'zap', 'note'];
console.log(`relay-lmdb-wsbench - ${url} | sample: ${recent.length} recent notes from ${authors.length} authors, ${old.length} older than 150 days`);

const shapes = {
	'ids (1), recent': () => [{ ids: [pick(recent).id] }],
	'ids (1), older than 150 days': () => [{ ids: [pick(old.length ? old : recent).id] }],
	'ids (50)': () => [{ ids: Array.from({ length: 50 }, () => pick(recent).id) }],
	'authors:[1] kinds:[0]': () => [{ authors: [pick(authors)], kinds: [0] }],
	'author, 20 notes': () => [{ authors: [pick(authors)], kinds: [1], limit: 20 }],
	'author, no kinds, limit 20': () => [{ authors: [pick(authors)], limit: 20 }],
	'feed (150 authors, kinds 1+6, limit 100)': () => [{ authors: Array.from({ length: 150 }, () => pick(authors)), kinds: [1, 6], limit: 100 }],
	'author, until 150 days ago': () => [{ authors: [pick(authors)], until: now - 86400 * 150, limit: 50 }],
	'notifications (#p, kinds 1/6/7/9735, limit 100)': () => [{ '#p': [pick(authors)], kinds: [1, 6, 7, 9735], limit: 100 }],
	'thread (#e)': () => [{ '#e': [pick(recent).id], kinds: [1, 7] }],
	'global (kinds:[1] limit 50)': () => [{ kinds: [1], limit: 50 }],
	'hashtag (#t, limit 50)': () => [{ '#t': [pick(words)], limit: 50 }],
	'time only (limit 100)': () => [{ until: now - Math.floor(Math.random() * 86400 * 300), limit: 100 }],
};

if (storePool) await storePool.exec('_queryStore', [storeDir, [{ limit: 1 }], 1, {}]);
console.log('shape'.padEnd(50) + 'p50 ms   p99 ms   max ms   events' + (storePool ? '  |  lmdb p50   p99 ms   events   plan' : ''));
for (const [name, build] of Object.entries(shapes)) {
	const times = [];
	const storeTimes = [];
	let events = 0;
	let storeEvents = 0;
	let plan = '';
	let closed = null;
	for (let i = 0; i < runs; i++) {
		const filters = build();
		const answer = await req(filters);
		times.push(answer.ms);
		events += answer.events.length;
		closed = closed || answer.closed;
		if (storePool) {
			// Unauthenticated, as the websocket client is: private kinds stay out.
			const started = performance.now();
			const stored = await storePool.exec('_queryStore', [storeDir, filters, 1000, { visibility: true }]);
			storeTimes.push(performance.now() - started);
			storeEvents += stored.events.length;
			plan = stored.status == 'success' ? stored.plans.join(',') : `${stored.status}: ${stored.message}`;
		}
	}
	const cell = value => value.toFixed(value < 10 ? 2 : 0).padStart(6);
	const store = storePool ? `  |  ${cell(percentile(storeTimes, 0.5)).padStart(8)}   ${cell(percentile(storeTimes, 0.99))}   ${String(Math.round(storeEvents / runs)).padStart(6)}   ${plan}` : '';
	console.log(`${name.padEnd(48)}${cell(percentile(times, 0.5))}   ${cell(percentile(times, 0.99))}   ${cell(Math.max(...times))}   ${String(Math.round(events / runs)).padStart(6)}${store}${closed ? `   CLOSED: ${closed}` : ''}`);
}

socket.close();
if (storePool) await storePool.terminate();
process.exit(0);
