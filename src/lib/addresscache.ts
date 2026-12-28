import { initRedis } from "./redis/client.js";

const redisCore = await initRedis(0, false);

/** Where nostr.json keeps the key of an address for a while. Names are the same in any case. */
const addressCacheKey = (name: string, domain: string): string => `nip05:${name}@${domain}`.toLowerCase();

/** For when an address is renamed, moved, switched off or deleted. */
const clearAddressCache = async (addresses: { username: string, domain: string }[]): Promise<void> => {
	for (const address of addresses) await redisCore.del(addressCacheKey(String(address.username), String(address.domain)));
};

export { addressCacheKey, clearAddressCache };
