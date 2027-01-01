// Brings a copy made by scripts/backup.mjs back. Stop the server first.
//
//   node scripts/restore.mjs backups/2027-01-01_0400
//
//   --check          only reads the copy to the end, and changes nothing
//   --parts a,b      relay, database, settings, files. All there are if not said
//   --yes            doesn't ask
//
// The password of a locked copy is asked for, or comes in BACKUP_PASSWORD.
import fs from 'fs';
import net from 'net';
import path from 'path';
import readline from 'readline';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const has = name => args.includes(name);
const option = name => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
const fail = message => { console.error(`restore - ${message}`); process.exit(1); };
if (!args[0] || args[0].startsWith('--')) fail('Say which copy: node scripts/restore.mjs backups/<copy>');
const copy = path.resolve(args[0]);
process.chdir(root);

const ask = (question, hidden = false) => new Promise(resolve => {
	const lines = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
	lines.question(question, answer => { lines.close(); if (hidden) process.stdout.write('\n'); resolve(answer.trim()); });
	if (hidden) lines._writeToOutput = () => undefined;
});
const isListening = (port, host) => new Promise(resolve => {
	const socket = net.connect({ port, host });
	socket.once('connect', () => { socket.destroy(); resolve(true); });
	socket.once('error', () => resolve(false));
});

const { default: config } = await import('config');
const { backupOptions } = await import('../dist/lib/backup/options.js');
const { readRecord } = await import('../dist/lib/backup/files.js');
const { checkBackup, restoreBackup } = await import('../dist/lib/backup/restore.js');

const record = readRecord(copy);
if (record == null) fail(`${copy} is not a copy, it has no backup.json`);
const options = backupOptions(config.util.toObject(), root, '');
options.password = record.locked ? process.env.BACKUP_PASSWORD || await ask('Password of the copy: ', true) : '';
const there = record.parts.map(part => part.part);
const parts = option('--parts') ? option('--parts').split(',') : there;
const missing = parts.find(part => !there.includes(part));
if (missing != undefined) fail(`The copy doesn't have ${missing}, it has ${there.join(', ')}`);

try {
	if (has('--check')) {
		await checkBackup(copy, options.password);
		console.log(`The copy is good: ${there.join(', ')}, made on ${new Date(record.at).toLocaleString()} with ${record.version}`);
		process.exit(0);
	}
	if (await isListening(config.get('server.port'), '127.0.0.1')) fail('The server is running, stop it first');
	const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
	if (version != record.version) console.log(`The copy is from ${record.version} and this is ${version}. An older copy is brought up to date when the server starts, a newer one may not work.`);
	if (!has('--yes')) {
		console.log(`This puts back ${parts.join(', ')}.${parts.includes('database') ? ` The tables of the database ${options.database.database} are replaced, and what they have now is lost.` : ''}`);
		if (await ask('Write yes to go on: ') != 'yes') fail('Nothing was changed');
	}
	await restoreBackup(copy, parts, options, text => console.log(text));
	console.log('Done. Give the files to the user of the server if it is another one, empty Redis if the machine is not new, and start the server.');
	process.exit(0);
} catch (error) { fail(error.message); }
