// Fills the relay tables of a DEVELOPMENT database with made-up, properly signed events, to
// test the relay with a realistic volume. Never run it against a production database.
// Run it from the server folder after a build, with the server stopped:
//
//   node scripts/relay-seed.mjs [--events 300000] [--authors 2000] [--days 400] [--tenant 1]
//
// Events are spread over --days, most of them recent, so both the memory window
// (relay.memoryDays) and the MySQL archive get their share.
import path from 'path';
import { fileURLToPath } from 'url';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);

const arg = (name, fallback) => {
	const index = process.argv.indexOf(`--${name}`);
	return index > 0 && process.argv[index + 1] != undefined ? Number(process.argv[index + 1]) : fallback;
};

const { initGlobalConfig, getConfig } = await import('../dist/lib/config/core.js');
await initGlobalConfig();
if (getConfig(null, ['environment']) != 'development') {
	console.error('relay-seed - Refusing to run: "environment" is not "development".');
	process.exit(1);
}
const { connect } = await import('../dist/lib/database/core.js');
const pool = await connect('relay-seed', 'relay');

const total = arg('events', 300000);
const authorCount = arg('authors', 2000);
const days = arg('days', 400);
const tenant = arg('tenant', 1);
const now = Math.floor(Date.now() / 1000);

const words = 'nostr relay bitcoin lightning zap note key sign event client server media blossom plebs sats node wallet open free speech code build ship test'.split(' ');
const pick = list => list[Math.floor(Math.random() * list.length)];
const text = length => {
	let out = '';
	while (out.length < length) out += pick(words) + ' ';
	return out.slice(0, length);
};

const authors = [];
for (let i = 0; i < authorCount; i++) {
	const secret = generateSecretKey();
	authors.push({ secret, pubkey: getPublicKey(secret) });
}
// A few authors write most of the notes.
const pickAuthor = () => authors[Math.floor(Math.pow(Math.random(), 2.5) * authors.length)];
// Most events are recent: about 60 % fall in the last quarter of the range.
const pickTime = () => now - Math.floor(Math.pow(Math.random(), 2.2) * days * 86400) - 60 - Math.floor(Math.random() * 3600);

const recent = [];
const remember = event => {
	if (recent.length < 20000) recent.push({ id: event.id, pubkey: event.pubkey });
	else recent[Math.floor(Math.random() * recent.length)] = { id: event.id, pubkey: event.pubkey };
};

const makeEvent = index => {
	// One profile, contact list and relay list per author first: replaceable, so only one each.
	if (index < authorCount * 3) {
		const author = authors[Math.floor(index / 3)];
		const which = index % 3;
		if (which == 0) return finalizeEvent({ kind: 0, created_at: pickTime(), tags: [], content: JSON.stringify({ name: text(12).trim(), about: text(80).trim() }) }, author.secret);
		if (which == 1) {
			const follows = new Set();
			const count = 5 + Math.floor(Math.random() * 150);
			while (follows.size < count) follows.add(pick(authors).pubkey);
			return finalizeEvent({ kind: 3, created_at: pickTime(), tags: Array.from(follows).map(pubkey => ['p', pubkey]), content: '' }, author.secret);
		}
		return finalizeEvent({ kind: 10002, created_at: pickTime(), tags: [['r', 'wss://relay.example.com'], ['r', 'wss://nos.example.org', 'read']], content: '' }, author.secret);
	}

	const author = pickAuthor();
	const created_at = pickTime();
	const roll = Math.random();
	const target = recent.length > 0 ? pick(recent) : null;
	let template;
	if (roll < 0.55 || target == null) {
		const tags = [];
		if (target && Math.random() < 0.4) tags.push(['e', target.id, '', 'reply'], ['p', target.pubkey]);
		if (Math.random() < 0.25) tags.push(['t', pick(words)]);
		template = { kind: 1, tags, content: text(40 + Math.floor(Math.pow(Math.random(), 3) * 1500)) };
	} else if (roll < 0.78) {
		template = { kind: 7, tags: [['e', target.id], ['p', target.pubkey]], content: '+' };
	} else if (roll < 0.84) {
		template = { kind: 6, tags: [['e', target.id], ['p', target.pubkey]], content: '' };
	} else if (roll < 0.89) {
		template = { kind: 9735, tags: [['p', target.pubkey], ['e', target.id], ['bolt11', 'lnbc' + text(200).replace(/ /g, '')], ['description', text(300)]], content: '' };
	} else if (roll < 0.94) {
		template = { kind: 1059, tags: [['p', pick(authors).pubkey]], content: Buffer.from(text(600)).toString('base64') };
	} else if (roll < 0.96) {
		template = { kind: 4, tags: [['p', pick(authors).pubkey]], content: Buffer.from(text(120)).toString('base64') + '?iv=' + Buffer.from(text(16)).toString('base64') };
	} else if (roll < 0.98) {
		// Addressable: the index in the d tag keeps every one of them a different address.
		template = { kind: 30023, tags: [['d', `article-${index}`], ['title', text(40).trim()], ['t', pick(words)]], content: text(2000 + Math.floor(Math.random() * 6000)) };
	} else {
		template = { kind: 1, tags: [['expiration', String(now + 86400 * 30)]], content: text(80) };
	}
	return finalizeEvent({ ...template, created_at }, author.secret);
};

const BATCH = 1000;
const started = Date.now();
let stored = 0;
for (let from = 0; from < total; from += BATCH) {
	const events = [];
	for (let i = from; i < Math.min(total, from + BATCH); i++) {
		const event = makeEvent(i);
		events.push(event);
		if (event.kind == 1) remember(event);
	}
	const eventRows = events.map(e => [true, false, e.id, e.pubkey, e.kind, e.created_at, e.content, e.sig, e.created_at, tenant]);
	const tagRows = [];
	for (const e of events) e.tags.forEach((tag, position) => tagRows.push([e.id, tag[0], tag[1] || '', position, tag.length > 2 ? JSON.stringify(tag.slice(2)) : null, e.created_at]));
	await pool.query('INSERT INTO events (active, checked, event_id, pubkey, kind, created_at, content, sig, received_at, tenantid) VALUES ?', [eventRows]);
	for (let i = 0; i < tagRows.length; i += 5000) {
		await pool.query('INSERT INTO eventtags (event_id, tag_name, tag_value, position, extra_values, created_at) VALUES ?', [tagRows.slice(i, i + 5000)]);
	}
	stored += events.length;
	if (stored % 20000 == 0) console.log(`relay-seed - ${stored} / ${total} events, ${Math.round(stored / ((Date.now() - started) / 1000))} events/s`);
}

console.log(`relay-seed - Done: ${stored} events from ${authorCount} authors over ${days} days in ${Math.round((Date.now() - started) / 1000)}s`);
process.exit(0);
