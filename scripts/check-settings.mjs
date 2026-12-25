// What a save of the settings page does to config/local.json.
//   node scripts/check-settings.mjs snapshot   keep a copy of config/local.json
//   node scripts/check-settings.mjs compare    list what changed in config/local.json since
// The page itself is checked by tests/settings-page.test.ts.
import { copyFileSync, existsSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL = path.join(root, 'config/local.json');
const SNAPSHOT = `${LOCAL}.snapshot`;

const isObject = (value) => value != null && typeof value == 'object' && !Array.isArray(value);

// Every leaf that differs between two configs, as dotted paths.
const diff = (a, b, prefix = '') => {
	const out = [];
	for (const key of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
		const where = prefix ? `${prefix}.${key}` : key;
		const left = a?.[key], right = b?.[key];
		if (isObject(left) && isObject(right)) out.push(...diff(left, right, where));
		else if (JSON.stringify(left) !== JSON.stringify(right)) out.push(`${where}: ${JSON.stringify(left)} -> ${JSON.stringify(right)}`);
	}
	return out;
};

if (process.argv[2] == 'snapshot') {
	copyFileSync(LOCAL, SNAPSHOT);
	console.log(`check-settings - kept ${path.relative(root, SNAPSHOT)}`);
	process.exit(0);
}
if (process.argv[2] == 'compare') {
	if (!existsSync(SNAPSHOT)) { console.error('check-settings - no snapshot yet: run "snapshot" first'); process.exit(1); }
	const changes = diff(JSON.parse(readFileSync(SNAPSHOT, 'utf8')), JSON.parse(readFileSync(LOCAL, 'utf8')));
	console.log(changes.length == 0 ? 'check-settings - config/local.json is unchanged' : `check-settings - ${changes.length} keys changed:\n  ${changes.join('\n  ')}`);
	process.exit(changes.length == 0 ? 0 : 1);
}

console.error('check-settings - usage: node scripts/check-settings.mjs snapshot | compare');
process.exit(1);
