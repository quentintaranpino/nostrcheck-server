import { dbMultiSelect } from "./database/core.js";
import { initRedis } from "./redis/client.js";

const redisCore = await initRedis(0, false);

// Names are compared without case in the database, the cache has to match.
const lightningCacheKey = (username: string, domain: string): string => `lightningaddress:${username.toLowerCase()}-${domain.toLowerCase()}`;

/**
 * Drops the cached Lightning redirect of a key, on every domain where it has an address.
 */
const clearLightningCache = async (pubkey: string): Promise<void> => {
    if (!pubkey) return;
    for (const row of await dbMultiSelect(["username", "domain"], "registered", "hex = ?", [pubkey], false)) {
        await redisCore.del(lightningCacheKey(row.username, row.domain));
    }
}

const getLightningAddress = async (pubkey: string) => {

    if (!pubkey || pubkey == "") return "";

    const LNAddress = await dbMultiSelect(["lightningaddress"], "lightning", "pubkey = ?", [pubkey], true);
    if (!LNAddress || LNAddress.length === 0 || !LNAddress[0].lightningaddress) return "";

    return LNAddress[0].lightningaddress;
    
}

export { getLightningAddress, lightningCacheKey, clearLightningCache };