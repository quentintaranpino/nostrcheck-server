// Reads events straight from the relay LMDB store, for the audits that used to be a SQL
// query: a NIP-01 filter in, one event per line (NDJSON) out. Read-only, and safe to run
// while the relay is up. Run it from the server folder after a build:
//
//   node scripts/relay-query.mjs '{"authors":["<hex>"],"kinds":[1],"limit":50}'
//   node scripts/relay-query.mjs '{"#p":["<hex>"]}' --count
//   echo '{"search":"word","kinds":[1]}' | node scripts/relay-query.mjs --limit 20
//
//   --limit N    events at most (default 1000; the filter's own limit still applies)
//   --tenant N   only the events of this tenant id
//   --count      print how many events match (and how many pubkeys) instead of the events
//   --explain    print the plan, the entries read and the time instead of the events
//   --path DIR   store to read (default relay.lmdb.path of the config)
//
// Nothing is hidden here: private kinds, banned and unchecked events all come out.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);

const args = process.argv.slice(2);
const option = name => {
	const index = args.indexOf(`--${name}`);
	if (index < 0) return undefined;
	const value = args[index + 1];
	args.splice(index, 2);
	return value;
};
const flag = name => {
	const index = args.indexOf(`--${name}`);
	if (index < 0) return false;
	args.splice(index, 1);
	return true;
};

const limit = Number(option('limit') ?? 1000);
const tenant = option('tenant');
let storePath = option('path');
const count = flag('count');
const explain = flag('explain');

let filter;
try {
	filter = JSON.parse(args[0] ?? fs.readFileSync(0, 'utf8'));
} catch (error) {
	console.error(`relay-query - The filter is not valid JSON: ${error.message}`);
	process.exit(1);
}
const filters = Array.isArray(filter) ? filter : [filter];

if (storePath == undefined) {
	const { initGlobalConfig } = await import('../dist/lib/config/core.js');
	await initGlobalConfig();
	const { getStorePath } = await import('../dist/lib/relay/store/shadow.js');
	storePath = getStorePath();
}

const { openStore } = await import('../dist/lib/relay/store/env.js');
const { queryEvents, collectRecords } = await import('../dist/lib/relay/store/query.js');

if (!fs.existsSync(storePath)) {
	console.error(`relay-query - There is no store at ${storePath}`);
	process.exit(1);
}
const opened = openStore(storePath, { readOnly: true });
if (opened.store == null) {
	console.error(`relay-query - Can't open the store at ${storePath}: ${opened.message}`);
	process.exit(1);
}

const options = { tenantid: tenant != undefined ? Number(tenant) : undefined, budgetMs: 60000 };

if (count) {
	const ids = new Set();
	const pubkeys = new Set();
	for (const one of filters) {
		const result = collectRecords(opened.store, one, 10000000, options);
		if (result.status != 'success') {
			console.error(`relay-query - ${result.status}: ${result.message}`);
			process.exit(1);
		}
		for (const record of result.records) {
			ids.add(record.id);
			pubkeys.add(record.pubkey);
		}
		console.error(`relay-query - plan ${result.plan}${result.indexOnly ? ' (index only)' : ''}, ${result.scanned} entries read in ${result.ms} ms${result.complete ? '' : ', NOT complete'}`);
	}
	console.log(JSON.stringify({ count: ids.size, pubkeys: pubkeys.size }));
	process.exit(0);
}

const result = queryEvents(opened.store, filters, limit, options);
if (result.status != 'success') {
	console.error(`relay-query - ${result.status}: ${result.message}`);
	process.exit(1);
}
if (!explain) for (const event of result.events) process.stdout.write(JSON.stringify(event) + '\n');
console.error(`relay-query - ${result.events.length} events, plan ${result.plans.join(', ')}, ${result.scanned} entries read in ${result.ms} ms${result.more ? ', more left' : ''}${result.complete || result.more ? '' : ', NOT complete'}`);
process.exit(0);
