// One-off import of the relay events from MySQL into the LMDB store (relay.lmdb.path).
// Run it from the server folder after a build, with the relay up in shadow mode or stopped:
//
//   node scripts/relay-lmdb-import.mjs [--batch 5000] [--pause 200] [--restart]
//
// It can be stopped and run again: it goes on from where it was. --restart reads
// everything again (events already stored are skipped).
import path from 'path';
import { fileURLToPath } from 'url';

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

const { openStore, closeStore, getStoreCount } = await import('../dist/lib/relay/store/env.js');
const { importEvents, mysqlImportSource } = await import('../dist/lib/relay/store/import.js');
const { getStorePath, getTenantScope } = await import('../dist/lib/relay/store/shadow.js');
const { getConfig } = await import('../dist/lib/config/core.js');

const opened = openStore(getStorePath(), { pageSize: Number(getConfig(null, ['relay', 'lmdb', 'pageSize'])) || undefined });
if (opened.store == null) {
	console.error(`relay-lmdb-import - Can't open the store: ${opened.message}`);
	process.exit(1);
}

const started = Date.now();
const result = await importEvents(opened.store, mysqlImportSource, {
	batchSize: arg('batch', 5000),
	pauseMs: arg('pause', 200),
	restart: process.argv.includes('--restart'),
	getScope: getTenantScope,
});

console.log(`relay-lmdb-import - ${result.status}${result.message ? `: ${result.message}` : ''}`);
console.log(`relay-lmdb-import - ${result.read} rows read, ${result.stored} stored, ${getStoreCount(opened.store)} events in the store, ${Math.round((Date.now() - started) / 1000)}s`);
console.log('relay-lmdb-import - Skipped:', result.skipped);

await closeStore(opened.store);
process.exit(result.status == 'success' ? 0 : 1);
