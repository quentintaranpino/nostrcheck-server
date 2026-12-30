
import { configStore, defaultConfig, Module } from "../../interfaces/config.js";
import { loadConfigOptions, updateLocalConfigKey } from "./local.js";
import { isOn } from "./modules.js";

const initGlobalConfig = async (): Promise<void> => {

    const versionConfig = process.env.npm_package_version ?? "0.0";
    const environmentConfig = process.env.NODE_ENV ?? await loadConfigOptions("environment");
    const multiTenancyConfig = await loadConfigOptions("multiTenancy");
    const autoLoginConfig = await loadConfigOptions("autoLogin");
    const serverConfig    = await loadConfigOptions("server");
    const mediaConfig     = await loadConfigOptions("media");
    const loggerConfig    = await loadConfigOptions("logger");
    const redisConfig     = await loadConfigOptions("redis");
    const storageConfig   = await loadConfigOptions("storage");
    const paymentsConfig  = await loadConfigOptions("payments");
    const registerConfig  = await loadConfigOptions("register");
    const sessionConfig   = await loadConfigOptions("session");
    const securityConfig  = await loadConfigOptions("security");
    const databaseConfig  = await loadConfigOptions("database");
    const pluginsConfig   = await loadConfigOptions("plugins");
    const relayConfig     = await loadConfigOptions("relay");
    const appearanceConfig = await loadConfigOptions("appearance");
    const notificationsConfig = await loadConfigOptions("notifications");

    const globalConfig = {
        version: versionConfig,
        environment: environmentConfig,
        multiTenancy: multiTenancyConfig,
        autoLogin: autoLoginConfig,
        server: serverConfig,
        media: mediaConfig,
        logger: loggerConfig,
        redis: redisConfig,
        storage: storageConfig,
        payments: paymentsConfig,
        register: registerConfig,
        session: sessionConfig,
        security: securityConfig,
        database: databaseConfig,
        plugins: pluginsConfig,
        relay: relayConfig,
        appearance: appearanceConfig,
        notifications: notificationsConfig,
    };

    // This list is the whole runtime config: a section present in local.json but
    // missing here reads back as undefined everywhere, and the feature behind it
    // is silently off with the file saying otherwise. Add new sections here as
    // well as to defaultConfig.
    configStore.global = globalConfig;
};

const deepMerge = (base: any, override: any): any => {
  // For primitives, empty string in override means "inherit from base".
  // Without this a stale empty tenant value wipes out a populated global value.
  if (typeof base !== 'object' || base === null) {
    if (override === undefined || override === null || override === "") return base;
    return override;
  }
  // Lists are replaced whole. Merged by index, a tenant list shorter than the
  // global one came back padded with the global tail. Empty means "inherit".
  if (Array.isArray(base)) {
    const list = typeof override === "string" ? toConfigList(override) : override;
    return Array.isArray(list) && list.length > 0 ? list : base;
  }

  if (typeof override !== 'object' || override === null) return base;

  const result: any = { ...base };

  for (const key in override) {
    if (override.hasOwnProperty(key)) {
      if (key in base) {
        result[key] = deepMerge(base[key], override[key]);
      } else {
        result[key] = override[key];
      }
    }
  }

  return result;
};

// The id of a domain, or of the one it is a subdomain of: cdn. and relay. are
// the same server and follow the settings of their domain.
const resolveDomainId = (tenant: string | null): string | null => {
  let name = tenant ? tenant.toLowerCase() : "";
  while (name.split(".").length > 2 && !configStore.domainMap.domainToId[name]) {
    name = name.split(".").slice(1).join(".");
  }
  return configStore.domainMap.domainToId[name] || null;
};

/**
 * Whether a request's host is one of this server: its domains, cdn. and relay. included, the
 * configured host, or a name that only works on this computer or network. A request can carry any other.
 */
const isOwnHost = (host: string): boolean => {
  const name = String(host || "").toLowerCase();
  const main = String(configStore.global?.server?.host || "").toLowerCase().split(":")[0];
  return resolveDomainId(name) !== null || (main !== "" && (name === main || name.endsWith(`.${main}`)))
    || /(^|\.)(localhost|local|lan|internal|home|test)$/.test(name) || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)[\d.]+$/.test(name) || name === "[::1]" || name === "::1";
};

/**
 * * Get a configuration value for a specific tenant or globally.
 * * @param {string | null} tenant - The tenant (domain) for which to get the configuration. If null, gets the global configuration.
 * * @param {string[]} keyPath - The path to the configuration key as an array of strings.
 * * @returns {any} - The configuration value, or undefined if not found.
 * */
const getConfig = (tenant: string | null, keyPath: string[]): any => {

  const multiTenancy = configStore.global?.multiTenancy;
  const domainId = resolveDomainId(tenant);

  let globalValue = configStore.global;
  for (const key of keyPath) {
    if (globalValue && typeof globalValue === "object" && key in globalValue) {
      globalValue = globalValue[key];
    } else {
      globalValue = undefined;
      break;
    }
  }

  let domainValue;
  if (multiTenancy && domainId && configStore.tenants[domainId]) {
    domainValue = configStore.tenants[domainId];
    for (const key of keyPath) {
      if (domainValue && typeof domainValue === "object" && key in domainValue) {
        domainValue = domainValue[key];
      } else {
        domainValue = undefined;
        break;
      }
    }
  }

  if (globalValue === undefined && domainValue === undefined) return undefined;
  if (domainValue === undefined) return globalValue;
  if (globalValue === undefined) return domainValue;

  return deepMerge(globalValue, domainValue);
};

/**
 * * Turn a configuration value into a list of strings.
 * * The settings page used to store lists as the text typed in the field ("a, b"), so both shapes are read.
 * * @param {unknown} value - An array or a comma-separated string.
 * * @returns {string[]} - The trimmed, non-empty items.
 * */
const toConfigList = (value: unknown): string[] => {
  const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return items.map((item) => String(item).trim()).filter((item) => item != "");
};

/**
 * * Set a configuration value for a specific tenant or globally.
 * * @param {string} tenant - The domain for which to set the configuration. If empty, sets the global configuration.
 * * @param {string[]} keyPath - The path to the configuration key as an array of strings.
 * * @param {string | boolean | number | object | undefined} newValue - The new value to set for the configuration key.
 * * @returns {Promise<boolean>} - Returns true if the configuration was successfully set, false otherwise.
 * */
const setConfig = async (tenant: string, keyPath: string[], newValue: string | boolean | number | object | undefined): Promise<boolean> => {

  if (!keyPath || keyPath.length === 0) {
    return false;
  }

  let domainId = tenant ? configStore.domainMap.domainToId[tenant] : null;

  // A domain named but not loaded was added after the start. If it isn't a domain of
  // this server either, nothing is saved: its value would become everybody's.
  if (tenant && !domainId) {
    const { loadTenants } = await import("./tenant.js");
    await loadTenants();
    domainId = configStore.domainMap.domainToId[tenant];
    if (!domainId) {
      console.error("Config not saved, unknown domain:", tenant);
      return false;
    }
  }

  // Every domain loaded has its own object, empty without overrides. Without one its settings
  // could not be read, and saving now would replace them all with this one.
  if (domainId && !configStore.tenants[domainId]) {
    console.error("Config not saved, the settings of this domain could not be read:", tenant);
    return false;
  }

  const target = domainId ? configStore.tenants[domainId] : configStore.global;
  
  let current = target;
  for (let i = 0; i < keyPath.length - 1; i++) {
    if (current[keyPath[i]] === undefined || current[keyPath[i]] === null) {
      current[keyPath[i]] = {};
    }
    current = current[keyPath[i]];
  }
  // Not saved, not used: or it would work until the next start.
  const last = keyPath[keyPath.length - 1];
  const had = Object.prototype.hasOwnProperty.call(current, last), before = current[last];
  current[last] = newValue;
  const saved = await saveConfig(domainId, keyPath, newValue);
  if (!saved) { if (had) current[last] = before; else delete current[last]; }
  return saved;
};

const saveConfig = async (domainId: string | null | undefined, keyPath: string[], newValue: string | boolean | number | object | undefined): Promise<boolean> => {

  if (domainId) {
    try {
      const configJson = JSON.stringify(configStore.tenants[domainId]);
      const { dbUpsert } = await import("../database/core.js");
      const result = await dbUpsert("tenantconfig", { domainid: domainId, config: configJson }, ["domainid"]);
      return result > 0;
    } catch (error) {
      console.error("Error updating config for domainId", domainId, error);
      return false;
    }
  } else {
    try {
      const key = keyPath.join(".");
      const updated = await updateLocalConfigKey(key, newValue);
      return updated;
    } catch (error) {
      console.error("Error updating global config in file", error);
      return false;
    }
  }
};

/**
 * Removes a key from an object by its path and drops the parents it leaves empty.
 * @param target - The object to change.
 * @param keyPath - Path of the key.
 * @returns True when the key was there.
 */
const unsetPath = (target: any, keyPath: string[]): boolean => {
  const parents: any[] = [];
  let current = target;
  for (let i = 0; i < keyPath.length - 1; i++) {
    if (current == null || typeof current != "object" || !(keyPath[i] in current)) return false;
    parents.push(current);
    current = current[keyPath[i]];
  }
  const last = keyPath[keyPath.length - 1];
  if (current == null || typeof current != "object" || !(last in current)) return false;
  delete current[last];

  // An empty parent would still read as an override of the whole group.
  for (let i = parents.length - 1; i >= 0; i--) {
    const child = parents[i][keyPath[i]];
    if (child && typeof child == "object" && Object.keys(child).length == 0) delete parents[i][keyPath[i]];
    else break;
  }
  return true;
};

/**
 * Whether a tenant holds its own value for a key, apart from what it inherits.
 * @param tenant - The domain.
 * @param keyPath - Path of the key.
 * @returns True when the tenant overrides it.
 */
const hasTenantOverride = (tenant: string, keyPath: string[]): boolean => {
  const domainId = tenant ? configStore.domainMap.domainToId[tenant] : null;
  let current = domainId ? configStore.tenants[domainId] : undefined;
  for (const key of keyPath) {
    if (current == null || typeof current != "object" || !(key in current)) return false;
    current = current[key];
  }
  return current !== undefined;
};

/**
 * Removes the value a tenant holds for a key, so the domain goes back to the global one.
 * @param tenant - The domain.
 * @param keyPath - Path of the key.
 * @returns True when the tenant no longer overrides the key, false if the domain is unknown or the save failed.
 */
const removeTenantOverride = async (tenant: string, keyPath: string[]): Promise<boolean> => {
  const domainId = tenant ? configStore.domainMap.domainToId[tenant] : null;
  if (!domainId || !keyPath || keyPath.length == 0) return false;
  if (!configStore.tenants[domainId]) return true;

  const before = JSON.stringify(configStore.tenants[domainId]);
  if (!unsetPath(configStore.tenants[domainId], keyPath)) return true;

  try {
    const { dbUpsert } = await import("../database/core.js");
    const result = await dbUpsert("tenantconfig", { domainid: domainId, config: JSON.stringify(configStore.tenants[domainId]) }, ["domainid"]);
    if (result > 0) return true;
  } catch (error) {
    console.error("Error removing config override for domainId", domainId, error);
  }
  // Not saved: memory goes back to what the database still holds.
  configStore.tenants[domainId] = JSON.parse(before);
  return false;
};

const getModules = (domain: string | null = null, onlyActive : boolean): Module[] => {

  const domainId = resolveDomainId(domain);

  const globalModules = configStore.global?.server?.availableModules || {};
  const tenantModules = domainId ? configStore.tenants?.[domainId]?.server?.availableModules || {} : {};

  const merged: Record<string, Module> = { ...globalModules };
  for (const name in tenantModules) {
    merged[name] = {
      ...merged[name],
      ...tenantModules[name],
    };
  }

  let modules = Object.entries(merged).map(([name, module]) => ({ ...module, enabled: isOn(merged, name) }));
  if (onlyActive) {
    modules = modules.filter((m) => m.enabled);
  }

  // Always add the logger module
  modules.push({
    name: "logger",
    enabled: true,
    path: "/",
    methods: ["Library"],
    description: "This module manages the server logs engine.",
  });

  return modules;
};

// What each page shows comes from these.
const PAGE_MODULES: { [page: string]: string[] } = { gallery: ["media"], cdn: ["media"], relay: ["relay"], register: ["register"], directory: ["register", "nostraddress"] };

/** Whether a page is there: its modules are on, and the site didn't take it out. */
const isPageShown = (page: string, tenant: string): boolean =>
  getConfig(tenant, ["appearance", "pages", page, "enabled"]) !== false && (PAGE_MODULES[page] || []).every(name => isModuleEnabled(name, tenant));

const isModuleEnabled = (moduleName: string, tenant: string): boolean => {
  return getModules(tenant, true).some((m) => m.name === moduleName);
}

const getModuleInfo = (moduleName: string, tenant: string): Module | undefined => {
  const modules = getModules(tenant, false);
  return modules.find((m) => m.name === moduleName);
}

/**
 * Public WebSocket address of the relay of a host: relay.url, or relay.<host> when it isn't set (#58).
 * @param hostname - The host of the request.
 */
const getRelayUrl = (hostname: string): string => String(getConfig(hostname, ["relay", "url"]) || "").trim() || `wss://relay.${hostname}`;

const getTenants = (): { id: string; domain: string }[] => {
  const result: { id: string; domain: string }[] = [];

  const ids = configStore?.domainMap?.idToDomain || {};
  for (const id in ids) {
    result.push({ id, domain: ids[id] });
  }

  return result;
};


const getFullConfig = (domain: string | null = null): any => {
  const domainId = domain ? configStore.domainMap.domainToId[domain] : null;

  if (domainId && configStore.tenants[domainId]) {
    return deepMerge(configStore.global, configStore.tenants[domainId]);
  }

  return configStore.global;
};

export { isOwnHost, configStore, initGlobalConfig, getConfig, getFullConfig, setConfig, unsetPath, hasTenantOverride, removeTenantOverride, toConfigList, isModuleEnabled, isPageShown, getModules, getModuleInfo, getRelayUrl, getTenants };
