import path from "path";
import fs, { promises as fsPromises } from "fs";
import config from "config";
import { exit } from "process";

import { defaultConfig, localPath, necessaryKeys } from "../interfaces/config.js";
import { getConfig } from "../lib/config/core.js";

const checkConfigNecessaryKeys = async () : Promise<void> => {

	let missingFields = [];
	for (const key of necessaryKeys){
		let value = config.get(key);
		if (value === undefined || value === "") {
			const envKey = key.toUpperCase().replace(/\./g, '_');
			value = process.env[envKey];
			console.debug(envKey, /token|key|secret|password|nsec/i.test(envKey) ? "[redacted]" : process.env[envKey])
			if (value === undefined || value === "") {
				missingFields.push(key);
			}
		}
	}
	
	// Regenerate pubkey if missing and secretkey is present
	if (missingFields.includes("server.pubkey") && !missingFields.includes("server.secretKey")){
		console.warn("No pubkey found in config file. Generating new pubkey.")
		const { getConfig, setConfig } = await import("../lib/config/core.js");
		const { getPubkeyFromSecret } = await import("../lib/nostr/core.js");
		const pubkey = await getPubkeyFromSecret(getConfig(null, ["server", "secretKey"]));
		if (pubkey !== "") {
			missingFields = missingFields.filter((field) => field !== "server.pubkey");
			setConfig("", ["server", "pubkey"], pubkey);
		}
	}

	// Pubkey and secretkey generation if missing
	if (missingFields.includes("server.pubkey") || missingFields.includes("server.secretKey")){
		console.warn("No pubkey or secret key found in config file. Generating new keys.")
		const { createkeyPair } = await import("../lib/nostr/core.js");
		const keyPair = await createkeyPair();
		if (keyPair.publicKey && keyPair.secretKey){
			const { setConfig } = await import("../lib/config/core.js");
			missingFields = missingFields.filter((field) => field !== "server.pubkey" && field !== "server.secretKey");
			setConfig("", ["server", "pubkey"], keyPair.publicKey);
			setConfig("", ["server", "secretKey"], keyPair.secretKey);
			console.info("Config file updated with new default fields. Please restart the server");
        	exit(3);
		}
	}

	if (missingFields.length > 0){
		console.error(" ------------------------------------------------------------ ")
		console.error("|  Empty necessary fields in local config file.              |")
		console.error("|  Please edit config file and then restart the app.         |")
		console.error("|  Execute: nano config/local.json                           |")
		console.error(" ------------------------------------------------------------ ")
		console.error(" For more information visit:")
		console.error(" https://github.com/quentintaranpino/nostrcheck-server/blob/main/docs/configuration.md")
		console.error(" ")
		console.error(" Missing fields: ");
		missingFields.forEach((field) => {
			console.error(" " + field);
		});
		console.error(" ")
		exit(1);
	}

}

/**
 * One-off move from the old layout (files/<pubkey>/<filename>) to hashed
 * folders (files/<md5[0:4]>/<filename>). Only rows whose file is still in the
 * old place are touched: a NULL localPath on its own isn't a legacy file (an
 * upload interrupted by a restart leaves one too), and resetting those rows on
 * failure is what made the same files fail on every boot.
 *
 * @returns Whether any file was migrated.
 */
const migrateDBLocalpath = async () : Promise<boolean> => {

	if (getConfig(null, ["storage", "type"]) !== "local") return false;

	const mediaPath = getConfig(null, ["storage", "local", "mediaPath"]);
	if (!mediaPath || !fs.existsSync(mediaPath)) return false;

	const { dbMultiSelect, dbUpdate } = await import("../lib/database/core.js");
	const candidates = await dbMultiSelect(["id", "filename", "pubkey", "type"],
									"mediafiles",
									"(localPath IS NULL or localPath = '')",
									[],
									false);
	if (!candidates || candidates.length == 0) return false;

	const legacy = candidates.filter(item => item.pubkey && item.filename && fs.existsSync(path.join(mediaPath, item.pubkey, item.filename)));
	if (legacy.length == 0) return false;

	console.log("Migrating", legacy.length, "files to the hashed folder layout, it can take a while...");

	const { generatefileHashfromfile, getHashedPath } = await import("../lib/hash.js");

	let migrated = 0;
	for (const item of legacy) {

		const { id, pubkey, type } = item;
		let filename: string = item.filename;
		const oldFolder = path.join(mediaPath, pubkey);

		try {

			// Old avatars and banners were stored by name, the new layout wants the hash.
			if (filename.includes("avatar") || filename.includes("banner")) {
				const newType = filename.includes("avatar") ? "avatar" : "banner";
				const hashedName = await generatefileHashfromfile(path.join(oldFolder, filename)) + path.extname(filename);
				if (!hashedName || hashedName === path.extname(filename)) {
					console.error(`migrateDBLocalpath - Unable to hash ${filename}, left as is`);
					continue;
				}
				await fsPromises.rename(path.join(oldFolder, filename), path.join(oldFolder, hashedName));
				if (!await dbUpdate("mediafiles", { type: newType, filename: hashedName }, ["id"], [id])) {
					await fsPromises.rename(path.join(oldFolder, hashedName), path.join(oldFolder, filename));
					console.error(`migrateDBLocalpath - Unable to update record ${id}, left as is`);
					continue;
				}
				filename = hashedName;
			} else if (!type) {
				await dbUpdate("mediafiles", { type: "media" }, ["id"], [id]);
			}

			const hashpath = await getHashedPath(filename);
			await fsPromises.mkdir(path.join(mediaPath, hashpath), { recursive: true });
			await fsPromises.rename(path.join(oldFolder, filename), path.join(mediaPath, hashpath, filename));

			if (!await dbUpdate("mediafiles", { localPath: hashpath }, ["id"], [id])) {
				console.error(`migrateDBLocalpath - Moved ${filename} but could not record its localPath (record ${id})`);
				continue;
			}
			migrated++;

		} catch (error) {
			console.error(`migrateDBLocalpath - Unable to migrate ${filename} (record ${id}): ${error}`);
		}
	}

	for (const pubkey of new Set(legacy.map(item => item.pubkey))) {
		const oldFolder = path.join(mediaPath, pubkey);
		try {
			if (fs.existsSync(oldFolder) && fs.readdirSync(oldFolder).length === 0) fs.rmdirSync(oldFolder);
		} catch (error) {
			console.error(`migrateDBLocalpath - Unable to remove empty folder ${oldFolder}: ${error}`);
		}
	}

	console.log(`Migration complete: ${migrated} of ${legacy.length} files moved.`);
	return migrated > 0;
}

const prepareAPPConfig = async(): Promise<boolean> =>{

	if (fs.existsSync(localPath)){
		await checkConfigNecessaryKeys();
		return true;
	}else{
        console.warn("Local config file not found. Creating new one.");

        try {
            fs.writeFileSync(localPath, JSON.stringify(defaultConfig, null, 2));
            console.info("Creating local config file: " + localPath);
            console.warn("Please edit config file and then restart the app.");
        } catch (err) {
            console.error("An error occured while writing config JSON File.", err);
            process.exit(1);
        }
    }

    return false;
}


const prepareAppFolders = async () => {
    const paths = ["storage.local.tempPath", "storage.local.mediaPath", "logger.logPath"];

    for (const path of paths) {
        if (!config.has(path)) {
            console.error(`${path} is not defined in config file. Check config file.`);
            process.exit(1);
        }

        try {
            await fsPromises.access(config.get(path));
        } catch {
            try {
                await fsPromises.mkdir(config.get(path));
            } catch (err) {
                console.error(`Failed to create directory: ${config.get(path)}`, err);
                process.exit(1);
            }
        }

        if (path === "storage.local.tempPath") {
            const files = await fsPromises.readdir(config.get(path));
            await Promise.all(files.map(file => fsPromises.rm(`${config.get(path)}${file}`, { recursive: true, force: true }).catch(err => console.error(`Failed to delete file: ${file}`, err))));
        }
    }
}

const prepareApp = async() => {
	await prepareAPPConfig();
	await prepareAppFolders();
}

export { checkConfigNecessaryKeys, prepareApp, migrateDBLocalpath };