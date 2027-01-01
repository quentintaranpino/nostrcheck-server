// From the settings of the server to what a copy needs. No project imports: the scripts load this too.

import path from "path";

import type { BackupOptions, BackupPart } from "../../interfaces/backup.js";
import { backupParts } from "../../interfaces/backup.js";

const whole = (value: unknown, fallback: number): number => Number.isFinite(Number(value)) && value !== "" && value != null ? Math.max(0, Math.floor(Number(value))) : fallback;

/** Folder of the copies, as it is in the settings or "backups". */
const backupFolder = (root: string, folder: unknown): string => path.resolve(root, String(folder || "") || "backups");

/**
 * What a copy of this server takes.
 * @param config - The whole config, as in config/local.json.
 * @param root - Folder of the server.
 * @param version - Version of the server.
 * @param env - With Docker the database comes from here.
 */
const backupOptions = (config: any, root: string, version: string, env: NodeJS.ProcessEnv = process.env): BackupOptions => {
	const chosen = config.server?.backups ?? {};
	const storage = config.relay?.storage ?? "lmdb";
	const isThere = (part: BackupPart): boolean => part == "relay" ? storage != "mysql" : part == "files" ? config.storage?.type == "local" : true;
	return {
		root, version,
		folder: backupFolder(root, chosen.folder),
		parts: backupParts.filter(part => chosen[part] === true && isThere(part)),
		keep: { daily: whole(chosen.daily, 2), weekly: whole(chosen.weekly, 1), monthly: whole(chosen.monthly, 1) },
		minFreeGB: whole(chosen.minFreeGB, 10),
		password: chosen.locked === true ? String(chosen.password || "") : "",
		database: {
			host: env.DATABASE_HOST || config.database?.host || "127.0.0.1",
			user: env.DATABASE_USER || config.database?.user || "",
			password: env.DATABASE_PASSWORD || config.database?.password || "",
			database: env.DATABASE_DATABASE || config.database?.database || "",
		},
		relayPath: path.resolve(root, config.relay?.lmdb?.path || "data/relay-lmdb"),
		relayOnly: storage == "lmdb-only",
		mediaPath: path.resolve(root, config.storage?.local?.mediaPath || "files"),
		unreviewed: chosen.unreviewed !== false,
	};
};

export { backupOptions, backupFolder };
