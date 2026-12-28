import { AddressOffer } from "../interfaces/account.js";
import { getConfig, isModuleEnabled } from "./config/core.js";
import { getDomains } from "./domains.js";
import { siteLook } from "./frontend/look.js";
import { calculateSatoshi } from "./payments/core.js";
import { isUsernameAvailable } from "./register.js";

const NAME = /^[a-z0-9_-]{1,64}$/;

/** What a name of this length costs on a domain. */
const priceOf = (domain: string, length: number): number => calculateSatoshi(domain, "reversed", length,
	getConfig(domain, ["register", "minUsernameLength"]), getConfig(domain, ["register", "maxUsernameLength"]), Number(getConfig(domain, ["payments", "satoshi", "registerMaxSatoshi"])) || 0);

/**
 * The domains where a key can still register, with what a name costs on each. The ones that charge go first.
 * @param name - The name they would like.
 * @param owned - Domains where the key has an address: there is one per key on each.
 */
const addressOffers = async (name: string, owned: string[]): Promise<AddressOffer[]> => {
	if (!NAME.test(name)) return [];
	const open = Object.entries(await getDomains()).filter(([domain]) => !owned.includes(domain) && isModuleEnabled("register", domain));
	const offers = await Promise.all(open.map(async ([domain, info]): Promise<AddressOffer> => {
		const min = Number(info.minUsernameLength) || 1, max = Number(info.maxUsernameLength) || 64;
		return {
			domain, min, max,
			state: name.length < min ? "short" : name.length > max ? "long" : await isUsernameAvailable(name, domain) ? "free" : "taken",
			price: priceOf(domain, name.length),
			from: priceOf(domain, max),
			invite: info.requireinvite == true,
			color: siteLook(domain).look.accentColor,
		};
	}));
	return offers.sort((a, b) => Number(b.from > 0) - Number(a.from > 0) || Number(a.invite) - Number(b.invite) || a.domain.localeCompare(b.domain));
};

export { addressOffers, priceOf };
