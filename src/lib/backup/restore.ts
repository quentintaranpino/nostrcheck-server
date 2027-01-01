// Brings a copy back, with the server stopped (scripts/restore.mjs). What there was is moved
// aside, not deleted, except the database, whose tables are replaced by the ones of the copy.

import fs from "fs";
import path from "path";
import { pipeline } from "stream/promises";

import type { BackupOptions, BackupPart, BackupRecord } from "../../interfaces/backup.js";
import { checkPart, databaseArgs, feed, findProgram, openPart, readJson, readRecord, writeJson } from "./files.js";
import { backupName } from "./plan.js";
import { checkUploads, restoreUploads } from "./uploads.js";

const CONFIG = "config/local.json";

/** Reads every file of a copy to the end. Throws with the first thing that is wrong. */
const checkBackup = async (copy: string, password: string): Promise<BackupRecord> => {
	const record = readRecord(copy);
	if (record == null) throw new Error(`${copy} is not a copy, it has no backup.json`);
	if (record.locked && password == "") throw new Error("the copy is locked, it needs its password");
	for (const part of record.parts) await (part.part == "files" ? checkUploads(path.dirname(copy), password) : checkPart(copy, part, password));
	return record;
};

/**
 * Puts a copy in its place.
 * @param copy - Folder of the copy.
 * @param parts - Which ones of its parts.
 * @param options - Where things go in this server, and its database.
 * @param say - Told what it is doing.
 */
const restoreBackup = async (copy: string, parts: BackupPart[], options: Pick<BackupOptions, "root" | "password" | "database" | "relayPath" | "mediaPath">, say: (text: string) => void): Promise<void> => {

	const record = await checkBackup(copy, options.password);
	const aside = `before-${backupName(Date.now())}`;
	const partOf = (name: BackupPart) => parts.includes(name) ? record.parts.find(part => part.part == name) : undefined;
	const tar = () => findProgram("tar", "tar.exe");

	const settings = partOf("settings");
	if (settings) {
		say("Settings");
		const config = path.join(options.root, CONFIG);
		const here = readJson<any>(config);
		if (here) fs.copyFileSync(config, `${config}.${aside}`);
		await openPart(copy, settings, options.password, source => feed(source, tar(), ["-C", options.root, "-xf", "-"]));
		// The database and Redis of this machine are the ones it has, not the ones of the other.
		const brought = readJson<any>(config);
		if (here && brought) writeJson(config, { ...brought, database: here.database ?? brought.database, redis: here.redis ?? brought.redis });
	}

	const relay = partOf("relay");
	if (relay) {
		say("Events of the relay");
		// Inside its folder: with Docker it is a volume and can't be moved.
		const store = path.join(options.relayPath, "data.mdb");
		fs.mkdirSync(options.relayPath, { recursive: true });
		await openPart(copy, relay, options.password, source => pipeline(source, fs.createWriteStream(`${store}.coming`)));
		if (fs.existsSync(store)) {
			fs.renameSync(store, `${store}.${aside}`);
			say(`The events there were are in ${store}.${aside}`);
		}
		fs.rmSync(path.join(options.relayPath, "lock.mdb"), { force: true });
		fs.renameSync(`${store}.coming`, store);
	}

	const database = partOf("database");
	if (database) {
		say("Database");
		await openPart(copy, database, options.password, source => feed(source, findProgram("mariadb", "mysql", "mariadb.exe"), [...databaseArgs(options.database), options.database.database], { MYSQL_PWD: options.database.password }));
	}

	if (partOf("files")) {
		say("Uploaded files");
		say(`${await restoreUploads(path.dirname(copy), options.password, options.mediaPath)} files brought`);
	}
};

export { checkBackup, restoreBackup };
