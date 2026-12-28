// Import of the relay events from MySQL into the LMDB store (relay.lmdb.path). The server
// runs it by itself with relay.storage = "lmdb" (src/lib/relay/store/autoimport.ts). By hand,
// from the server folder after a build, with the relay up in shadow mode or stopped:
//
//   node scripts/relay-lmdb-import.mjs [--batch 5000] [--pause 200] [--restart] [--lost]
//
// It can be stopped and run again: it goes on from where it was. --restart reads
// everything again (events already stored are skipped). --lost only tries again the events left out before.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// Started by the server: it ends with it, and the next start goes on from there.
if (process.send) process.on('disconnect', () => process.exit(1));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);

const arg = (name, fallback) => {
	const index = process.argv.indexOf(`--${name}`);
	return index > 0 && process.argv[index + 1] != undefined ? Number(process.argv[index + 1]) : fallback;
};

const { initGlobalConfig } = await import('../dist/lib/config/core.js');
await initGlobalConfig();
const { loadTenants } = await import('../dist/lib/config/tenant.js');
await loadTenants();

const { openStore, closeStore, getFollowed, getStoreCount } = await import('../dist/lib/relay/store/env.js');
const { restoreToMySQL } = await import('../dist/lib/relay/store/restore.js');
const { restoreTarget } = await import('../dist/lib/relay/database.js');
const { importEvents, importLost, mysqlImportSource, mysqlLostSource } = await import('../dist/lib/relay/store/import.js');
const { getStorePath, getTenantScope } = await import('../dist/lib/relay/store/shadow.js');
const { getConfig } = await import('../dist/lib/config/core.js');

const opened = openStore(getStorePath(), { pageSize: Number(getConfig(null, ['relay', 'lmdb', 'pageSize'])) || undefined });
if (opened.store == null) {
	console.error(`relay-lmdb-import - Can't open the store: ${opened.message}`);
	process.exit(1);
}

// Ids of the events whose rows no longer give their id: other relays may still have them.
const lostFile = path.join(String(getConfig(null, ['logger', 'logPath']) || 'logs/'), 'relay-lmdb-lost.txt');

const started = Date.now();
let result;
if (process.argv.includes('--lost')) {
	const still = [];
	const ids = fs.existsSync(lostFile) ? fs.readFileSync(lostFile, 'utf8').split('\n').filter(id => /^[0-9a-f]{64}$/.test(id)) : [];
	result = await importLost(opened.store, mysqlLostSource, ids, { batchSize: arg('batch', 2000), pauseMs: arg('pause', 200), getScope: getTenantScope, onLost: id => still.push(id) });
	if (result.status == 'success') fs.writeFileSync(lostFile, still.map(id => `${id}\n`).join(''));
} else result = await importEvents(opened.store, mysqlImportSource, {
	batchSize: arg('batch', 5000),
	pauseMs: arg('pause', 200),
	restart: process.argv.includes('--restart'),
	getScope: getTenantScope,
	beforeWipe: async () => {
		const back = await restoreToMySQL(opened.store, getFollowed(opened.store), restoreTarget);
		console.log(`relay-lmdb-import - ${back.checked} recent events looked at before emptying the store, ${back.restored} written back to MySQL${back.message ? `: ${back.message}` : ''}`);
		return back.status == 'success';
	},
	onLost: id => fs.appendFileSync(lostFile, `${id}\n`),
});

console.log(`relay-lmdb-import - ${result.status}${result.message ? `: ${result.message}` : ''}`);
console.log(`relay-lmdb-import - ${result.read} rows read, ${result.stored} stored, ${getStoreCount(opened.store)} events in the store, ${Math.round((Date.now() - started) / 1000)}s`);
console.log('relay-lmdb-import - Skipped:', result.skipped);
if (result.skipped['id mismatch']) console.log(`relay-lmdb-import - The ids left out for good are in ${lostFile}`);

await closeStore(opened.store);
process.exit(result.status == 'success' ? 0 : 1);
