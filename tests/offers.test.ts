import { describe, expect, it, vi } from "vitest";

const settings: Record<string, any> = {
	"me.test": { max: 0, module: true },
	"paid.test": { max: 2100, module: true },
	"club.test": { max: 0, module: true, invite: true },
	"closed.test": { max: 0, module: false },
};
vi.mock("../src/lib/config/core.js", () => ({
	getConfig: (domain: string, path: string[]) => ({ minUsernameLength: 3, maxUsernameLength: 20, registerMaxSatoshi: settings[domain]?.max })[path[path.length - 1]],
	isModuleEnabled: (_name: string, domain: string) => settings[domain].module,
}));
vi.mock("../src/lib/domains.js", () => ({ getDomains: async () => Object.fromEntries(Object.keys(settings).map(domain => [domain, { minUsernameLength: 3, maxUsernameLength: 20, requireinvite: settings[domain].invite == true }])) }));
vi.mock("../src/lib/frontend/look.js", () => ({ siteLook: () => ({ look: { accentColor: "#112233" } }) }));
vi.mock("../src/lib/payments/core.js", () => ({ calculateSatoshi: (_d: string, _m: string, size: number, _min: number, max: number, sats: number) => sats == 0 ? 0 : size >= max ? 500 : sats }));
vi.mock("../src/lib/register.js", () => ({ isUsernameAvailable: async (name: string) => name != "ana" }));

import { addressOffers } from "../src/lib/offers.js";
import { offerText } from "../src/lib/frontend/offers.js";

describe("addresses a key can still get", () => {
	it("leaves out the domains it is on and the closed ones, and puts first the ones with a price", async () => {
		expect((await addressOffers("marta", ["me.test"])).map(offer => offer.domain)).toEqual(["paid.test", "club.test"]);
	});

	it("says the price, and whether the name can be had", async () => {
		const [paid] = await addressOffers("marta", []);
		expect(paid).toMatchObject({ state: "free", price: 2100, from: 500 });
		expect(offerText(paid)).toEqual({ price: "2,100 sats", note: "Paid once, no renewals", free: true });
		expect(offerText((await addressOffers("ana", []))[0]).free).toBe(false);
		expect(offerText((await addressOffers("al", []))[0])).toEqual({ price: "From 500 sats", note: "3 characters or more", free: false });
	});

	it("asks nothing for a name that can't be one", async () => {
		expect(await addressOffers("no spaces", [])).toEqual([]);
	});
});
