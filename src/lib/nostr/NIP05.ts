// https://github.com/nostr-protocol/nips/blob/master/05.md

import { getConfig } from "../config/core.js";
import { logger } from "../logger.js";
import { initRedis } from "../redis/client.js";
import { readRelayList } from "../relay/webevents.js";
import { getOwnRelays } from "./core.js";

const redisCore = await initRedis(0, false);

// How long a list that had to be asked to other relays is kept, found or not.
const FOUND_SECONDS = 24 * 60 * 60;
const MAX_RELAYS = 10;

/** Where nostr.json keeps the key of an address for a while. Names are the same in any case. */
const addressCacheKey = (name: string, domain: string): string => `nip05:${name}@${domain}`.toLowerCase();

/** For when an address is renamed, moved, switched off or deleted. */
const clearAddressCache = async (addresses: { username: string, domain: string }[]): Promise<void> => {
	for (const address of addresses) await redisCore.del(addressCacheKey(String(address.username), String(address.domain)));
};

/**
 * The relays a relay list (kind 10002) says its person writes to, where the others find them.
 * @param tags - The tags of the event.
 * @returns The addresses, without repeating any.
 */
const getWriteRelays = (tags: string[][]): string[] => {
	const found = new Set<string>();
	for (const tag of tags) {
		if (tag[0] != "r" || tag[2] == "read") continue;
		try {
			const url = new URL(String(tag[1]).trim());
			if (url.protocol == "wss:" && url.username == "" && url.hostname.includes(".")) found.add(url.href.replace(/\/$/, ""));
		} catch { /* not an address */ }
	}
	return [...found].slice(0, MAX_RELAYS);
};

/**
 * The relays of a pubkey for the "relays" of nostr.json. From our own relay when it has the list.
 * If not the others are asked behind the answer, so the next one has them.
 * @param pubkey - The pubkey in hex.
 * @returns The addresses, empty when they aren't known.
 */
const getAddressRelays = async (pubkey: string): Promise<string[]> => {
	const key = `nip05relays:${pubkey}`;
	try {
		const cached = await redisCore.get(key);
		if (cached) return JSON.parse(cached);

		const own = getWriteRelays(await readRelayList(pubkey));
		await redisCore.set(key, JSON.stringify(own), { EX: own.length > 0 ? getConfig(null, ["redis", "expireTime"]) : FOUND_SECONDS });
		if (own.length == 0) {
			getOwnRelays(pubkey).then(async ({ write }) => {
				if (write.length > 0) await redisCore.set(key, JSON.stringify(write), { EX: FOUND_SECONDS });
			}).catch(error => logger.debug(`getAddressRelays - Error asking for the relays of ${pubkey}: ${error}`));
		}
		return own;
	} catch (error) {
		logger.error(`getAddressRelays - Error reading the relays of ${pubkey}: ${error}`);
		return [];
	}
};

export { addressCacheKey, clearAddressCache, getAddressRelays, getWriteRelays };
