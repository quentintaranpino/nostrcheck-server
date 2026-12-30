import { TenantInfo } from "../../interfaces/tenants.js";
import { configStore, getConfig, isModuleEnabled } from "./core.js";

const RETRY_MS = 10 * 1000;

const readTenantConfig = (domain: string, config: unknown): any => {
  if (!config) return {};
  try {
    return typeof config === "string" ? JSON.parse(config) : config;
  } catch (error) {
    console.error("Error reading the settings of", domain, error);
    return undefined;
  }
};

/**
 * Loads the active domains and their settings. Called again when the list of
 * domains changes: the new ones are added and the ones gone are dropped.
 */
const loadTenants = async (): Promise<void> => {
      const { dbMultiSelect } = await import("../database/core.js");
      // Both in one query: read apart, a failed one looked like a domain without settings.
      const domainRows = await dbMultiSelect(["domains.id AS id", "domains.domain AS domain", "tenantconfig.config AS config"], "domains LEFT JOIN tenantconfig ON tenantconfig.domainid = domains.id", "domains.active = ?", ["1"], false);
      // There is always one, the server's own: an empty list is a failed query.
      if (domainRows.length == 0) {
        if (Object.keys(configStore.domainMap.domainToId).length == 0) setTimeout(() => { loadTenants().catch(() => undefined); }, RETRY_MS).unref();
        return;
      }

      const idToDomain: { [id: string]: string } = {};
      const domainToId: { [domain: string]: string } = {};
      for (const row of domainRows) {
        if (!configStore.tenants[row.id]) configStore.tenants[row.id] = readTenantConfig(row.domain, row.config);
        idToDomain[row.id] = row.domain;
        domainToId[row.domain] = row.id;
      }
      configStore.domainMap.idToDomain = idToDomain;
      configStore.domainMap.domainToId = domainToId;
};

const getPublicTenantConfig = async (domain: string): Promise<TenantInfo | null> => {

  const tenantInfo : TenantInfo = {
      maxsatoshi: isModuleEnabled("payments",domain) ? getConfig(domain, ["payments", "satoshi", "registerMaxSatoshi"]) : 0,
      requireinvite: getConfig(domain, ["register", "requireinvite"]),
      requirepayment: isModuleEnabled("payments",domain) ? getConfig(domain, ["payments", "satoshi", "registerMaxSatoshi"]) > 0 : false,
      minUsernameLength: getConfig(domain, ["register", "minUsernameLength"]),
      maxUsernameLength: getConfig(domain, ["register", "maxUsernameLength"]),
      freeGB: getConfig(null, ["media", "quota", "enabled"]) ? getConfig(domain, ["media", "quota", "registeredGB"]) : 0,
  };

  return tenantInfo;
};

export { loadTenants, getPublicTenantConfig };