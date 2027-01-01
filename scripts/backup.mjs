// Makes a copy of the server, which can be up: the events of the relay, the database, the
// settings with the logos and texts, and the uploaded files if they are chosen. What goes in
// and how many stay comes from Settings > Backups, and it works with the automatic ones off.
//
//   node scripts/backup.mjs
//
//   --folder DIR     where to leave it
//   --keep N         how many stay there, instead of the daily, weekly and monthly ones
//   --parts a,b      relay, database, settings, files
//   --reviewed       of the files, only the ones somebody has reviewed
//   --clean          makes no copy, only takes out of them the files banned since
//
// The last line it writes is the folder of the copy. It ends with 1 when it fails.
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = name => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
process.chdir(root);
process.umask(0o077);

const { default: config } = await import('config');
const { backupOptions, backupFolder } = await import('../dist/lib/backup/options.js');
const { cleanBackups, makeBackup } = await import('../dist/lib/backup/make.js');
const { backupParts } = await import('../dist/interfaces/backup.js');

const fail = message => { console.error(`backup - ${message}`); process.exit(1); };
const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const options = backupOptions(config.util.toObject(), root, version);
if (config.util.toObject().server?.backups?.locked === true && options.password == '') fail('The copies have to be locked and there is no password. Write it in Settings > Backups');

if (option('--folder')) options.folder = backupFolder(root, option('--folder'));
if (option('--keep')) options.keep = { daily: Math.max(1, Number(option('--keep')) || 1), weekly: 0, monthly: 0 };
if (option('--parts')) {
	const wanted = option('--parts').split(',');
	const unknown = wanted.find(part => !backupParts.includes(part));
	if (unknown != undefined) fail(`There is no part called ${unknown}`);
	options.parts = backupParts.filter(part => wanted.includes(part));
}

if (args.includes('--reviewed')) options.unreviewed = false;
if (args.includes('--clean')) {
	try {
		console.log(`${await cleanBackups(options)} files taken out of the copies`);
		process.exit(0);
	} catch (error) { fail(error.message); }
}

// Started by the server: it knows what is being copied, and stops with it.
if (process.send) process.on('disconnect', () => process.exit(1));
const record = await makeBackup(options, part => { if (process.send) process.send({ part }); else console.log(`Copying ${part}`); });
if (record.error != '') fail(record.error);
console.log(`${record.parts.map(part => `${part.part} ${Math.ceil(part.bytes / 1048576)} MB`).join(', ')}, in ${Math.round(record.took / 1000)} s and checked`);
console.log(path.join(options.folder, record.name));
process.exit(0);
