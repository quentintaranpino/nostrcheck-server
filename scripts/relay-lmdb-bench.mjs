// Synthetic benchmark of the relay LMDB store: fills a throwaway store with made-up events
// and times the REQ shapes of the spec through a reader worker thread, as the relay does.
// Run it after a build, away from production:
//
//   node scripts/relay-lmdb-bench.mjs [--events 200000] [--pageSize 8192] [--dir <folder>] [--keep]
//
// The numbers say how the engine behaves, not how production will: real sizes and real
// filters come from scripts/relay-lmdb-measure.mjs and relay.lmdb.filterSample.
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import workerpool from 'workerpool';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { openStore, closeStore, getStoreCount } = await import('../dist/lib/relay/store/env.js');
const { putEvents } = await import('../dist/lib/relay/store/write.js');

const arg = (name, fallback) => {
	const index = process.argv.indexOf(`--${name}`);
	return index > 0 && process.argv[index + 1] != undefined ? process.argv[index + 1] : fallback;
};

const total = Number(arg('events', 200000));
const pageSize = Number(arg('pageSize', 8192));
const dir = path.resolve(arg('dir', fs.mkdtempSync(path.join(os.tmpdir(), 'relay-lmdb-bench-'))));
const hex = bytes => crypto.randomBytes(bytes).toString('hex');
const pick = list => list[Math.floor(Math.random() * list.length)];

// A few very active authors and a long tail, as on a real relay.
const authors = Array.from({ length: Math.max(1000, Math.floor(total / 40)) }, () => hex(32));
const pickAuthor = () => authors[Math.floor(Math.pow(Math.random(), 3) * authors.length)];
const words = 'nostr relay bitcoin lightning zap note event client key sign the a of to and in is it for on with as at by this that from'.split(' ');
const text = length => {
	let out = '';
	while (out.length < length) out += pick(words) + ' ';
	return out.slice(0, length);
};

const now = Math.floor(Date.now() / 1000);
const recentIds = [];
const articles = [];
const makeEvent = () => {
	const roll = Math.random();
	const event = { id: hex(32), pubkey: pickAuthor(), created_at: now - Math.floor(Math.random() * 86400 * 365), kind: 1, tags: [], content: '', sig: hex(64), tenantid: 1 };
	if (roll < 0.45) {
		event.content = text(40 + Math.floor(Math.random() * 400));
		if (Math.random() < 0.5 && recentIds.length > 0) event.tags.push(['e', pick(recentIds), '', 'reply'], ['p', pickAuthor()]);
		if (Math.random() < 0.3) event.tags.push(['t', pick(words)]);
	} else if (roll < 0.65) {
		event.kind = 7;
		event.content = '+';
		event.tags.push(['e', pick(recentIds) || hex(32)], ['p', pickAuthor()]);
	} else if (roll < 0.72) {
		event.kind = 6;
		event.tags.push(['e', pick(recentIds) || hex(32)], ['p', pickAuthor()]);
	} else if (roll < 0.87) {
		// Gift wraps: random base64, which LZ4 can't shrink.
		event.kind = 1059;
		event.content = crypto.randomBytes(600 + Math.floor(Math.random() * 1600)).toString('base64');
		event.tags.push(['p', pickAuthor()]);
	} else if (roll < 0.92) {
		event.kind = 0;
		event.content = JSON.stringify({ name: text(12), about: text(120), picture: `https://example.com/${hex(8)}.jpg` });
	} else if (roll < 0.95) {
		event.kind = 3;
		for (let i = 0; i < 50 + Math.floor(Math.random() * 400); i++) event.tags.push(['p', pick(authors)]);
	} else if (roll < 0.98) {
		event.kind = 30078;
		event.content = crypto.randomBytes(300 + Math.floor(Math.random() * 1200)).toString('base64');
		event.tags.push(['d', pick(['settings', 'drafts', 'mutes', hex(4)])]);
	} else {
		event.kind = 30023;
		event.content = text(2000 + Math.floor(Math.random() * 8000));
		event.tags.push(['d', hex(6)], ['t', pick(words)], ['title', text(40)]);
		if (articles.length < 5000) articles.push({ author: event.pubkey, d: event.tags[0][1] });
	}
	if (recentIds.length < 5000) recentIds.push(event.id); else recentIds[Math.floor(Math.random() * 5000)] = event.id;
	return event;
};

const percentile = (values, p) => values.sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))];
const dirSize = folder => fs.readdirSync(folder).reduce((sum, file) => sum + fs.statSync(path.join(folder, file)).size, 0);
const mb = bytes => `${(bytes / 1048576).toFixed(1)} MB`;

// Write
const opened = openStore(dir, { pageSize });
if (opened.store == null) {
	console.error(`relay-lmdb-bench - ${opened.message}`);
	process.exit(1);
}
const store = opened.store;

let jsonBytes = 0;
const sampleIds = [];
const writeStart = Date.now();
for (let done = 0; done < total; done += 1000) {
	const batch = Array.from({ length: Math.min(1000, total - done) }, makeEvent);
	for (const event of batch) jsonBytes += JSON.stringify(event).length;
	const results = await putEvents(store, batch, { scope: 0, enforce: false });
	results.forEach((result, index) => {
		if (result.stored && sampleIds.length < 20000) sampleIds.push(batch[index].id);
	});
}
await store.root.flushed;
const writeMs = Date.now() - writeStart;

console.log(`relay-lmdb-bench - ${dir} | pageSize ${pageSize}`);
// Replaced versions are gone: what is left is what a relay would hold.
const live = getStoreCount(store);
let usedBytes = 0;
const lines = [];
for (const name of ['ev', 'id', 'ca', 'kc', 'pkc', 'tg', 'ad']) {
	const stats = store[name].getStats();
	const pages = stats.treeBranchPageCount + stats.treeLeafPageCount + stats.overflowPages;
	usedBytes += pages * stats.pageSize;
	lines.push(`        ${name.padEnd(4)} ${String(stats.entryCount).padStart(9)} entries ${mb(pages * stats.pageSize).padStart(10)} depth ${stats.treeDepth} overflow pages ${stats.overflowPages}`);
}
console.log(`write   ${total} events offered, ${live} live, ${Math.round(total / (writeMs / 1000))} events/s in batches of 1000`);
// The file grows ahead of the data; the pages in use are what the data takes.
console.log(`size    ${mb(usedBytes)} in use (${Math.round(usedBytes / live)} B per live event), file ${mb(dirSize(dir))}, event JSON offered ${mb(jsonBytes)}`);
for (const line of lines) console.log(line);

// One single write, as the relay does them: the time until it is visible to readers.
const single = [];
for (let i = 0; i < 200; i++) {
	const t = performance.now();
	await putEvents(store, [makeEvent()], { scope: 0, enforce: false });
	single.push(performance.now() - t);
}
console.log(`write   one event per transaction: p50 ${percentile(single, 0.5).toFixed(2)} ms, p99 ${percentile(single, 0.99).toFixed(2)} ms`);

// Read, through a worker thread with the env opened read-only next to this writer.
const pool = workerpool.pool(path.join(root, 'dist/lib/relay/workers/storeQuery.js'), { maxWorkers: 1 });
const openStart = performance.now();
await pool.exec('_queryStore', [dir, [{ ids: [sampleIds[0]] }], 10, {}]);
console.log(`read    first query in a new worker (thread start + env open): ${(performance.now() - openStart).toFixed(0)} ms`);

const busiest = authors.slice(0, 500);
const shapes = {
	'ids (1)': () => [{ ids: [pick(sampleIds)] }],
	'ids (50)': () => [{ ids: Array.from({ length: 50 }, () => pick(sampleIds)) }],
	'authors:[1] kinds:[0]': () => [{ authors: [pickAuthor()], kinds: [0] }],
	'author, 20 notes': () => [{ authors: [pickAuthor()], kinds: [1], limit: 20 }],
	'author, no kinds, limit 20': () => [{ authors: [pickAuthor()], limit: 20 }],
	'feed (500 authors, kinds 1+6, limit 100)': () => [{ authors: busiest, kinds: [1, 6], limit: 100 }],
	'author since > 90 days ago': () => [{ authors: [pickAuthor()], until: now - 86400 * 120, limit: 50 }],
	'notifications (#p, kinds 1/6/7/9735, limit 100)': () => [{ '#p': [pickAuthor()], kinds: [1, 6, 7, 9735], limit: 100 }],
	'thread (#e)': () => [{ '#e': [pick(recentIds)], kinds: [1, 7] }],
	'global (kinds:[1] limit 50)': () => [{ kinds: [1], limit: 50 }],
	'DMs (#p + 1059, limit 100)': () => [{ '#p': [pickAuthor()], kinds: [1059], limit: 100 }],
	'addressable (30023 + author + #d)': () => { const article = pick(articles); return [{ kinds: [30023], authors: [article.author], '#d': [article.d] }]; },
	'hashtag (#t, limit 50)': () => [{ '#t': [pick(words)], limit: 50 }],
	'time only (limit 100)': () => [{ until: now - Math.floor(Math.random() * 86400 * 300), limit: 100 }],
};

console.log('read    shape'.padEnd(56) + 'p50 ms   p99 ms   in-worker p50   events   plan');
for (const [name, build] of Object.entries(shapes)) {
	const wall = [];
	const inside = [];
	let events = 0;
	let plan = '';
	for (let i = 0; i < 300; i++) {
		const filters = build();
		const t = performance.now();
		const result = await pool.exec('_queryStore', [dir, filters, 5000, {}]);
		wall.push(performance.now() - t);
		inside.push(result.ms);
		events += result.events.length;
		plan = result.plans.join(',');
		if (result.status != 'success') throw new Error(`${name}: ${result.status} ${result.message}`);
	}
	console.log(`        ${name.padEnd(48)}${percentile(wall, 0.5).toFixed(2).padStart(6)}${percentile(wall, 0.99).toFixed(2).padStart(9)}${String(percentile(inside, 0.5)).padStart(12)}${String(Math.round(events / 300)).padStart(13)}   ${plan}`);
}

await pool.terminate();
await closeStore(store);
if (!process.argv.includes('--keep') && arg('dir', null) == null) fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);
