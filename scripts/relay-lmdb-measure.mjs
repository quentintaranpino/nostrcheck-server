// Phase 0 of the relay LMDB store: measures the events MySQL holds, read-only, to size the
// store before importing anything. Samples events by primary key (no table scan) and prints
// the size histogram, the tags LMDB would index, what MySQL uses today and an estimate of
// the store for 4 KB and 8 KB pages. Run it from the server folder after a build:
//
//   node scripts/relay-lmdb-measure.mjs [--points 500] [--rows 20]
//
// --points random places in the id range, --rows consecutive events read at each.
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
const { connect } = await import('../dist/lib/database/core.js');
const pool = await connect('relay-lmdb-measure', 'relay');

const points = arg('points', 500);
const rowsPerPoint = arg('rows', 20);
const mb = bytes => `${(bytes / 1048576).toFixed(0)} MB`;
const gb = bytes => `${(bytes / 1073741824).toFixed(1)} GB`;

// What MySQL uses today
const [tables] = await pool.query(`SELECT table_name AS name, table_rows AS row_estimate, data_length, index_length FROM information_schema.tables
	WHERE table_schema = DATABASE() AND table_name IN ('events', 'eventtags', 'eventmetadata')`);
let mysqlBytes = 0;
console.log('MySQL today (information_schema, row counts are estimates)');
for (const table of tables) {
	mysqlBytes += Number(table.data_length) + Number(table.index_length);
	console.log(`  ${String(table.name).padEnd(14)} ~${String(table.row_estimate).padStart(10)} rows  data ${mb(table.data_length).padStart(9)}  indexes ${mb(table.index_length).padStart(9)}`);
}
console.log(`  total ${gb(mysqlBytes)}`);
const [[filePerTable]] = await pool.query("SHOW VARIABLES LIKE 'innodb_file_per_table'");
console.log(`  innodb_file_per_table = ${filePerTable?.Value} ${filePerTable?.Value == 'ON' ? '(DROP TABLE gives the space back)' : '(tables live in ibdata1: DROP TABLE will NOT free disk)'}`);

// Sample
const [[range]] = await pool.query('SELECT MIN(id) AS low, MAX(id) AS high FROM events');
const low = Number(range.low) || 0;
const high = Number(range.high) || 0;
const sample = [];
for (let i = 0; i < points; i++) {
	const from = low + Math.floor(Math.random() * Math.max(1, high - low));
	const [rows] = await pool.query(`SELECT id, event_id, kind, active, LENGTH(content) AS content_bytes FROM events WHERE id >= ? ORDER BY id LIMIT ${Number(rowsPerPoint)}`, [from]);
	sample.push(...rows);
}
if (sample.length == 0) {
	console.log('No events to measure.');
	process.exit(0);
}

const active = sample.filter(row => Number(row.active) == 1);
const tagBytes = new Map();
const tagStats = { all: 0, indexed: 0 };
for (let i = 0; i < active.length; i += 1000) {
	const ids = active.slice(i, i + 1000).map(row => row.event_id);
	const [rows] = await pool.query('SELECT event_id, tag_name, tag_value, LENGTH(tag_name) + LENGTH(tag_value) + COALESCE(LENGTH(extra_values), 0) AS bytes FROM eventtags WHERE event_id IN (?)', [ids]);
	const seen = new Set();
	for (const row of rows) {
		// ["name","value",...] plus quotes, commas and brackets.
		tagBytes.set(row.event_id, (tagBytes.get(row.event_id) || 0) + Number(row.bytes) + 8);
		tagStats.all++;
		// tg takes single-letter tags, one entry per name + value in an event.
		const key = `${row.event_id}:${row.tag_name}:${row.tag_value}`;
		if (/^[a-zA-Z]$/.test(row.tag_name) && !seen.has(key)) {
			seen.add(key);
			tagStats.indexed++;
		}
	}
}

// id, pubkey, sig, created_at, kind and the JSON around them come to about 260 bytes.
const sizes = active.map(row => 260 + Number(row.content_bytes) + (tagBytes.get(row.event_id) || 0));
const buckets = [500, 1000, 2000, 4000, 8000, 16000, Infinity];
const counts = buckets.map(() => 0);
for (const size of sizes) counts[buckets.findIndex(limit => size < limit)]++;
const totalBytes = sizes.reduce((sum, size) => sum + size, 0);
const activeRatio = active.length / sample.length;
const eventsRow = tables.find(table => table.name == 'events');
const activeEvents = Math.round((Number(eventsRow?.row_estimate) || 0) * activeRatio);

console.log(`\nSample: ${sample.length} events, ${active.length} active (${(activeRatio * 100).toFixed(1)} %) -> ~${activeEvents} active events to import`);
console.log(`Event JSON size (estimated from content + tags): mean ${Math.round(totalBytes / sizes.length)} B, median ${sizes.sort((a, b) => a - b)[Math.floor(sizes.length / 2)]} B`);
buckets.forEach((limit, index) => {
	const from = index == 0 ? 0 : buckets[index - 1];
	console.log(`  ${String(from).padStart(6)} - ${limit == Infinity ? '      ' : String(limit).padStart(6)} B  ${String(counts[index]).padStart(7)}  ${(counts[index] / sizes.length * 100).toFixed(1).padStart(5)} %`);
});
console.log(`Tags per active event: ${(tagStats.all / active.length).toFixed(1)} stored today, ${(tagStats.indexed / active.length).toFixed(1)} would be indexed in tg`);

const kinds = new Map();
for (const row of active) kinds.set(row.kind, (kinds.get(row.kind) || 0) + 1);
console.log('Kinds in the sample: ' + Array.from(kinds.entries()).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([kind, count]) => `${kind} (${(count / active.length * 100).toFixed(1)} %)`).join(', '));

// Estimate. A value over about half a page goes to overflow pages, whole ones; the rest
// share leaf pages. Index entries are key + value + 8 bytes of node header, on pages about
// two thirds full (random inserts). LZ4 is left out: it does little on hex and base64.
const INDEX_FILL = 0.67;
const indexEntry = (key, value) => (key + value + 8) / INDEX_FILL;
const perEventIndexes = indexEntry(32, 10) + indexEntry(10, 73) + indexEntry(12, 5) + indexEntry(44, 5) + (tagStats.indexed / active.length) * indexEntry(27, 5);
console.log(`\nEstimated LMDB size for ~${activeEvents} events (indexes ~${Math.round(perEventIndexes)} B per event)`);
for (const pageSize of [4096, 8192]) {
	let ev = 0;
	let overflow = 0;
	for (const size of sizes) {
		const record = size + 20 + 14;
		if (record > pageSize / 2 - 16) {
			ev += Math.ceil((record + 16) / pageSize) * pageSize;
			overflow++;
		} else {
			ev += record;
		}
	}
	const perEvent = ev / sizes.length + perEventIndexes;
	console.log(`  pageSize ${pageSize}: ev ~${Math.round(ev / sizes.length)} B per event, ${(overflow / sizes.length * 100).toFixed(1)} % of events on overflow pages, total ~${gb(perEvent * activeEvents)}`);
}
console.log('The page size is fixed when the store is created (relay.lmdb.pageSize): pick it before the import.');

process.exit(0);
