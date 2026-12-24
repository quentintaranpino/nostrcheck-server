import { TenantInfo } from "../../interfaces/tenants.js";
import { configStore, getConfig, isModuleEnabled } from "./core.js";

const loadTenantConfig = async (domainId: string): Promise<any> => {
  try {
    const query = "SELECT config FROM tenantconfig WHERE domainid = ?";
    const { dbSelect } = await import("../database/core.js");
    const configString = await dbSelect(query, "config", [domainId]);
    if (configString && typeof configString === "string" && configString !== "") {
      return JSON.parse(configString);
    }
    return null;
  } catch (error) {
    console.error("Error loading tenant config for domainId", domainId, error);
    return null;
  }
};

/**
 * Loads the active domains and their settings. Called again when the list of
 * domains changes: the new ones are added and the ones gone are dropped.
 */
const loadTenants = async (): Promise<void> => {
      const { dbMultiSelect } = await import("../database/core.js");
      const domainRows = await dbMultiSelect(["id", "domain"], "domains", "active = ?", ["1"], false);
      // There is always one, the server's own: an empty list is a failed query.
      if (domainRows.length == 0) return;

      const idToDomain: { [id: string]: string } = {};
      const domainToId: { [domain: string]: string } = {};
      for (const row of domainRows) {
        if (!configStore.tenants[row.id]) configStore.tenants[row.id] = await loadTenantConfig(row.id) ?? {};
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
  };

  return tenantInfo;
};

export { loadTenants, getPublicTenantConfig };