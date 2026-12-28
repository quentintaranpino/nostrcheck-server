import config from "config";
import fs from "fs";
import { exit } from "process";
import { Modules } from "../../interfaces/config.js";
import { localPath, oldPageTitles } from "../../interfaces/config.js";

// In one go: half a file, after a full disk or a crash, would lose the keys of the server.
const writeConfig = (file: string, content: string): void => {
	const partial = `${file}.new`;
	try {
		fs.writeFileSync(partial, content, { mode: fs.statSync(file).mode & 0o777 });
		fs.renameSync(partial, file);
	} catch (err) {
		fs.rmSync(partial, { force: true });
		// A file mounted on its own (Docker) can't be replaced, only written.
		if (!["EBUSY", "EXDEV", "EACCES", "EPERM"].includes(String((err as NodeJS.ErrnoException).code))) throw err;
		fs.writeFileSync(file, content);
	}
};

const syncDefaultConfigValues = async (defaultConf : Record<string,any>, localConf: string) : Promise<boolean> => {

	//Compare default config with local config json files
	const LocalConfig = JSON.parse(fs.readFileSync(localConf).toString());
	
	const titlesChanged = renewPageTitles(defaultConf, LocalConfig);
	const configChanged = await mergeConfigkey(defaultConf, LocalConfig);
	if (!configChanged && !titlesChanged) return false;
	
	try{
		console.debug("Updating config file: " + localConf)
		fs.copyFileSync(localConf, localConf + ".bak");
		writeConfig(localConf, JSON.stringify(LocalConfig, null, 4));
		return true;
	}catch(err){
		console.error("Error writing config file: ", err);
		console.error("Please make sure the file is writable and then restart the server")
		exit(1);
	}
	
};

/**
 * Gives the pages that still have the title of an earlier version the current one. An edited
 * title stays, and so does everything else of its page.
 * @returns Whether something changed.
 */
const renewPageTitles = (defaultConf: Record<string, any>, localConf: Record<string, any>): boolean => {
	let changed = false;
	const pages = localConf.appearance?.pages;
	if (!pages || typeof pages != "object") return false;
	for (const [name, titles] of Object.entries(oldPageTitles)) {
		const page = pages[name];
		const current = defaultConf.appearance.pages[name];
		if (!page || !titles.includes(page.title) || page.title == current.title) continue;
		page.title = current.title;
		if (name == "cdn") page.noindex = current.noindex;
		changed = true;
	}
	return changed;
};

let hasChanged = false;
const mergeConfigkey = async (defaultConfig: Record<string, unknown>, localConfig: Record<string, unknown>): Promise<boolean> => {
    const promises = [];

    for (const key in defaultConfig) {
        if (typeof defaultConfig[key] === 'object' && defaultConfig[key] !== null && !Array.isArray(defaultConfig[key])) {
            if (!localConfig[key]){
                localConfig[key] = {};
                hasChanged = true;
            }
            promises.push(mergeConfigkey(defaultConfig[key] as Record<string, unknown>, localConfig[key] as Record<string, unknown>));
        } else if (!Object.prototype.hasOwnProperty.call(localConfig, key)) {
            localConfig[key] = defaultConfig[key];
            console.warn("Missing config key: " + key + " - Adding default value:", defaultConfig[key]);
            hasChanged = true;
        }
    }

    await Promise.all(promises);
    return hasChanged;
}

const updateLocalConfigKey = async (key: string, value: string | number | boolean | object | undefined): Promise<boolean> => {
    try {
        const LocalConfig = JSON.parse(fs.readFileSync(localPath).toString());
        const keyParts = key.split(".");
        let currentPart = LocalConfig;

        for (let i = 0; i < keyParts.length - 1; i++) {
            if (!currentPart[keyParts[i]]) {
                currentPart[keyParts[i]] = {};
            }
            currentPart = currentPart[keyParts[i]];
        }

        currentPart[keyParts[keyParts.length - 1]] = value;

        // Never the value: some are secrets, and the console ends up in the journal.
        console.debug("Updating config file: " + localPath + " with key: " + key);
        fs.copyFileSync(localPath, localPath + ".bak");
        writeConfig(localPath, JSON.stringify(LocalConfig, null, 4));

        return true;
    } catch (err) {
        console.error("Error writing config file: ", err);
        return false;
    }
};

const loadConfigOptions = async (section:string) : Promise<Modules> => {
	try{
		return JSON.parse(JSON.stringify(config.get(section)));
	}catch(err){
		console.error("Error loading config options: ", err);
		return {};
	}
}

export { 
	updateLocalConfigKey, 
	syncDefaultConfigValues,
	renewPageTitles,
	loadConfigOptions,
};
