// The files of the owner's plugins, from the settings page: adding one,
// putting a new version in its place, taking one away. What arrives is code the
// server will run, so whoever sends it has just proved who they are
// (settings-lock.ts), and nothing stays in the folder that isn't a plugin.
import crypto from "crypto";
import fs from "fs";
import path from "path";

import { getConfig } from "../config/core.js";
import { logger } from "../logger.js";
import { initAllPlugins, isBuiltin, isUsed, tryFile } from "./core.js";
import { NAME } from "./manifest.js";

const MAX_BYTES = 256 * 1024;
// What the folder already has for whoever writes them.
const RESERVED = ["plugin", "plugin.d"];

interface PluginFileAnswer {
	status: number;
	message: string;
	// There is one with that name: it can be sent again to take its place.
	exists?: boolean;
	name?: string;
}

const folderOf = (): string => {
	const configured = getConfig(null, ["plugins", "path"]);
	if (!configured) return "";
	const folder = path.resolve(String(configured));
	try { fs.mkdirSync(folder, { recursive: true }); } catch { return ""; }
	return folder;
};

// One at a time: two with the same name would step on each other.
let last: Promise<unknown> = Promise.resolve();
const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
	const turn = last.then(work, work);
	last = turn.catch(() => undefined);
	return turn;
};

const add = async (name: string, code: string, replace: boolean, who: string): Promise<PluginFileAnswer> => {
	if (!NAME.test(name) || RESERVED.includes(name.toLowerCase())) return { status: 400, message: "The name of the file can have letters, numbers, - and _, and ends in .js" };
	if (isBuiltin(name)) return { status: 400, message: `${name} is the name of one that comes with the server. Give the file another name` };
	const bytes = Buffer.from(code, "utf8");
	if (bytes.length == 0) return { status: 400, message: "The file is empty" };
	if (bytes.length > MAX_BYTES) return { status: 413, message: `A plugin can be up to ${MAX_BYTES / 1024} KB` };
	if (code.includes("\u0000") || code.includes("\ufffd")) return { status: 400, message: "That is not a text file" };

	const folder = folderOf();
	if (!folder) return { status: 500, message: "The folder for your own plugins is not there and can't be made" };
	const target = path.join(folder, `${name}.js`);
	const exists = fs.existsSync(target);
	if (exists && !replace) return { status: 409, exists: true, message: `You already have a plugin called ${name}` };

	// Under a name that isn't a plugin's until it is known to be one.
	const incoming = path.join(folder, `.incoming-${crypto.randomBytes(6).toString("hex")}.js`);
	try {
		await fs.promises.writeFile(incoming, bytes, { flag: "wx", mode: 0o644 });
	} catch (error) {
		logger.error(`addPlugin - Can't write in ${folder}: ${error}`);
		return { status: 500, message: "The server can't write in the folder of your plugins" };
	}
	try {
		const problems = await tryFile(name, incoming);
		if (problems.length > 0) return { status: 400, message: `It can't be used. ${problems.join(". ")}` };
		if (exists) await fs.promises.rename(target, `${target}.old`);
		await fs.promises.rename(incoming, target);
	} catch (error) {
		logger.error(`addPlugin - ${name} could not be put in place: ${error}`);
		return { status: 500, message: "The file could not be saved" };
	} finally {
		await fs.promises.rm(incoming, { force: true }).catch(() => undefined);
	}

	logger.warn(`addPlugin - Plugin ${name} ${exists ? "replaced" : "added"} by ${who}, sha256 ${crypto.createHash("sha256").update(bytes).digest("hex")}`);
	await initAllPlugins();
	return { status: 200, name, message: exists ? `${name} has its new version` : isUsed(name) ? `${name} added. It was already switched on` : `${name} added. It is off until you turn it on` };
};

const remove = async (name: string, who: string): Promise<PluginFileAnswer> => {
	const folder = folderOf();
	const target = folder && NAME.test(name) ? path.join(folder, `${name}.js`) : "";
	if (!target || !fs.existsSync(target)) return { status: 404, message: "You don't have that plugin" };
	if (isUsed(name)) return { status: 409, message: "Turn it off and save first, in every domain that uses it" };
	try {
		await fs.promises.rename(target, `${target}.old`);
	} catch (error) {
		logger.error(`removePlugin - ${name} could not be taken away: ${error}`);
		return { status: 500, message: "The server can't write in the folder of your plugins" };
	}
	logger.warn(`removePlugin - Plugin ${name} removed by ${who}, kept as ${name}.js.old`);
	await initAllPlugins();
	return { status: 200, name, message: `${name} removed. Its file is kept as ${name}.js.old` };
};

/**
 * Puts a plugin in the owner's folder, switched off, once it is known to load.
 * @param name - Name of the file, without ".js".
 * @param code - What is in it.
 * @param replace - Whether it can take the place of one with the same name, which is kept as ".old".
 * @param who - Pubkey of the admin, for the log.
 */
const addPlugin = (name: string, code: string, replace: boolean, who: string): Promise<PluginFileAnswer> => inTurn(() => add(name, code, replace, who));

/**
 * Takes one of the owner's plugins away. The file stays as ".old", which isn't read.
 * @param name - Name of the file, without ".js".
 * @param who - Pubkey of the admin, for the log.
 */
const removePlugin = (name: string, who: string): Promise<PluginFileAnswer> => inTurn(() => remove(name, who));

export { addPlugin, removePlugin };
