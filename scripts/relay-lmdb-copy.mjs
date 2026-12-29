// Copies the relay LMDB store without its empty pages, opens the copy and compares it. The
// relay can be up: the copy has what there was when it began. To put the copy in the place of
// the store the server has to be stopped before copying, or what comes meanwhile is lost.
//
//   node scripts/relay-lmdb-copy.mjs /backups/relay-lmdb
//
//   --path DIR   store to copy (default relay.lmdb.path of the config)
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const at = args.indexOf('--path');
let storePath = at < 0 ? undefined : path.resolve(args.splice(at, 2)[1]);
const target = args[0] ? path.resolve(args[0]) : '';
process.chdir(root);

const fail = message => { console.error(`relay-lmdb-copy - ${message}`); process.exit(1); };
if (!target) fail('Say where to: node scripts/relay-lmdb-copy.mjs <folder>');
if (fs.existsSync(target) && fs.readdirSync(target).length > 0) fail(`${target} is not empty`);

if (!storePath) {
	const { default: config } = await import('config');
	storePath = path.resolve(config.has('relay.lmdb.path') ? config.get('relay.lmdb.path') : 'data/relay-lmdb');
}
const { closeStore, openStore, getStoreCount } = await import('../dist/lib/relay/store/env.js');

const open = folder => openStore(folder, { readOnly: true });
const count = store => Object.fromEntries(['ev', 'id', 'ca', 'kc', 'pkc', 'tg', 'ad', 'ex', 'del', 'van', 'wd', 'wc'].map(name => [name, store[name].getStats().entryCount]));
const megabytes = folder => Math.round(fs.statSync(path.join(folder, 'data.mdb')).size / 1048576);

const source = open(storePath);
if (source.store == null) fail(source.message);
const before = count(source.store);
const started = Date.now();
fs.mkdirSync(target, { recursive: true });
await source.store.root.backup(target, true);
const seconds = ((Date.now() - started) / 1000).toFixed(1);

const copy = open(target);
if (copy.store == null) fail(copy.message);
const after = count(copy.store);
console.log(`${getStoreCount(copy.store)} events in ${seconds} s, ${megabytes(storePath)} MB to ${megabytes(target)} MB`);
const different = Object.keys(before).filter(name => before[name] != after[name]);
if (different.length > 0) console.log(`Not the same count, normal if the relay is up: ${different.map(name => `${name} ${before[name]} / ${after[name]}`).join(', ')}`);
else console.log('The copy has the same entries as the store');
await closeStore(copy.store);
await closeStore(source.store);
process.exit(0);
