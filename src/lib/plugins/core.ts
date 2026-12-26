
import * as fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

import { logger } from "../logger.js";
import { plugin, pluginContext, pluginData, pluginStore } from "../../interfaces/plugins.js";
import * as NIP01 from "../nostr/NIP01.js";
import * as NIP19 from "../nostr/NIP19.js";
import * as registered from "../register.js";
import { getLocalFolder } from "../storage/local.js";
import { getConfig, getFullConfig, getTenants, isModuleEnabled } from '../config/core.js';
import { initRedis } from '../redis/client.js';

const redisPlugins = await initRedis (1, false);

// Config subtrees hidden from plugins. These carry credentials (session
// signing secret, redis/database/storage/payments/lightning creds, the webhook
// signing secret) or the server's nostr private key. Anything not listed here
// is considered public-ish config that a plugin may legitimately read.
const pluginConfigBlocklist: string[] = [
	"session",
	"redis",
	"database",
	"storage",
	"lightning",
	"payments",
	"notifications",
	"server.secretKey",
	// Still listed after the remote inspector goes: the keys stay in local.json.
	"media.mediainspector.remote",
];

/**
 * Returns a deep clone of the tenant config with the blocklisted paths
 * removed, so a plugin never sees live credentials or the server's nostr
 * secret key through its context.
 */
const sanitizePluginConfig = (config: any): any => {
	const cloned = JSON.parse(JSON.stringify(config || {}));
	for (const p of pluginConfigBlocklist) {
		const parts = p.split(".");
		let obj: any = cloned;
		for (let i = 0; i < parts.length - 1; i++) {
			if (!obj || typeof obj !== "object") { obj = null; break; }
			obj = obj[parts[i]];
		}
		if (obj && typeof obj === "object") {
			delete obj[parts[parts.length - 1]];
		}
	}
	return cloned;
};

// A plugin that asks other relays can take a while the first time; past this it counts as a no.
const PLUGIN_TIMEOUT = 10000;

/**
 * Loads the plugins of a tenant. Every file of the folder is listed, but only
 * the code of the ones an admin has switched on at some point is loaded: a .js
 * dropped in the folder does nothing by itself.
 * @param tenant - The domain, "" for the global ones.
 */
const initPlugins = async (tenant: string): Promise<boolean> => {

	const configPath = getConfig(null, ["plugins", "path"]);
	const pluginsPath = configPath ? getLocalFolder(configPath) : "";
	if (!pluginsPath) {
		logger.error(`initPlugins - No plugins path defined in config`);
		return false;
	}

	const pluginList = getConfig(tenant, ["plugins", "list"]) || {};
	const loaded: plugin[] = [];

	for (const p of fs.readdirSync(pluginsPath)) {
		if (!p.endsWith(".js")) continue;

		const name = p.slice(0, -3);
		if (!/^[A-Za-z0-9_-]+$/.test(name)) {
			logger.warn(`initPlugins - Skipping plugin file with non-standard name: ${p}`);
			continue;
		}

		// Not loaded, but there to be switched on.
		const off: plugin = { name, module: "", order: 0, enabled: false, execute: () => true };
		if (!Object.hasOwn(pluginList, name)) {
			loaded.push(off);
			continue;
		}

		try {
			const pluginModule = await import(`${pathToFileURL(path.join(pluginsPath, p)).href}?${Date.now()}`);
			const instance = typeof pluginModule.default == 'function' ? pluginModule.default() : null;

			if (typeof instance?.execute != 'function' || typeof instance.module != 'string') {
				logger.warn(`initPlugins - Plugin ${p} does not provide a valid structure (missing 'execute' function or 'module' field)`);
				loaded.push(off);
				continue;
			}

			// The file gives the name, it is what the config and the page know it by.
			instance.name = name;
			instance.order = Number(instance.order) || 0;
			instance.enabled = pluginList[name]?.enabled === true;
			loaded.push(instance);
			logger.info(`initPlugins - Plugin ${p} loaded in module '${instance.module || "all"}' (${instance.enabled ? "enabled" : "disabled"}) ${tenant}`);
		} catch (err) {
			// Switched on and broken: it stays and answers no, content doesn't pass unchecked.
			logger.error(`initPlugins - Error loading plugin ${p}: ${err}`);
			loaded.push({ ...off, enabled: pluginList[name]?.enabled === true, execute: () => false });
		}
	}

	pluginStore[tenant] = loaded.sort((a, b) => a.order - b.order);
	return true;
};

/**
 * Loads the plugins of the global config and of every domain.
 */
const initAllPlugins = async (): Promise<boolean> => {
	const results: boolean[] = [];
	for (const tenant of ["", ...getTenants().map((t) => t.domain)]) results.push(await initPlugins(tenant));
	return results.every(Boolean);
};

// cdn. and relay. follow their domain, as the config does. Any other host, the global ones.
const pluginsOf = (tenant: string): plugin[] => {
	let name = (tenant || "").toLowerCase();
	while (name.split(".").length > 2 && !pluginStore[name]) name = name.split(".").slice(1).join(".");
	return pluginStore[name] || pluginStore[""] || [];
};

const listPlugins = async (tenant: string): Promise<{ order: number; enabled: boolean; name: string; module: string; }[]> => {
	if (!pluginStore[""]) await initAllPlugins();
	return pluginsOf(tenant).map((p) => ({
		order: p.order,
		enabled: p.enabled,
		name: p.name,
		module: p.module
	}));
};

/**
 * Asks the enabled plugins of a module, in order. All of them have to say yes:
 * a no, an error or no answer in time is a no.
 */
const executePlugins = async (input: pluginData, tenant: string): Promise<boolean> => {

	if (!isModuleEnabled("plugins", tenant)) return true;

	// An empty module is a plugin for all of them.
	const plugins = pluginsOf(tenant).filter((p) => p.enabled === true && (p.module === "" || p.module === input.module));
	if (plugins.length === 0) return true;

	const context: pluginContext = {
		config: sanitizePluginConfig(getFullConfig(tenant)),
		logger: logger,
		redis: redisPlugins,
		nostr: {
			NIP01: NIP01,
			NIP19: NIP19
		},
		registered: registered
	};

	for (const plugin of plugins) {
		let timer: NodeJS.Timeout | undefined;
		try {
			const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("no answer in time")), PLUGIN_TIMEOUT); });
			const result = await Promise.race([plugin.execute(input, context), timeout]);
			logger.debug(`executePlugins - Plugin ${plugin.name} returned ${result} | ${input.module} | ${tenant}`);
			if (result !== true) return false;
		} catch (err) {
			logger.error(`executePlugins - Error executing plugin ${plugin.name}: ${err}`);
			return false;
		} finally {
			clearTimeout(timer);
		}
	}

	return true;
};

export { initPlugins, initAllPlugins, listPlugins, executePlugins };
