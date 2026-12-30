import { beforeEach, describe, expect, it, vi } from "vitest";
import { nip19 } from "nostr-tools";

const state = vi.hoisted(() => ({ config: {} as any, relayOn: true, known: [] as string[] }));
vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../src/lib/redis/client.js", () => ({ initRedis: async () => ({ get: async () => null, set: async () => {}, del: async () => {} }) }));
vi.mock("../src/lib/database/core.js", () => ({ dbMultiSelect: async () => [{ hex: "ab".repeat(32) }] }));
vi.mock("../src/lib/accounts.js", () => ({ LISTED_ROW: "active = 1" }));
vi.mock("../src/lib/security/ips.js", () => ({ isIpAllowed: async () => ({ banned: false, ip: "127.0.0.1" }) }));
vi.mock("../src/lib/nostr/NIP05.js", () => ({ addressCacheKey: () => "key", getAddressRelays: async () => [...state.known] }));
vi.mock("../src/lib/config/core.js", () => ({
	getConfig: (_domain: string, path: string[]) => path.reduce((value, key) => value?.[key], state.config),
	getRelayUrl: (host: string) => `wss://relay.${host}`,
	isModuleEnabled: (name: string) => name != "relay" || state.relayOn,
}));

import { getNostraddress } from "../src/controllers/nostraddress.js";

const server = "cd".repeat(32), person = "ab".repeat(32), owner = "ef".repeat(32);
const ask = async (name: string): Promise<any> => {
	let body: any;
	const res: any = { status: () => res, send: (sent: any) => { body = sent; return res; } };
	await getNostraddress({ query: { name }, hostname: "one.test", path: "/" } as any, res);
	return body;
};

beforeEach(() => {
	state.config = { server: { pubkey: server }, redis: { expireTime: 300 }, register: { addresses: { relays: true, ownRelay: false, domainKey: "" } } };
	state.relayOn = true;
	state.known = ["wss://theirs.test"];
});

describe("what an address says", () => {
	it("the relays of its person, unless the settings say no", async () => {
		expect(await ask("ann")).toEqual({ names: { ann: person }, relays: { [person]: ["wss://theirs.test"] } });
		state.config.register.addresses.relays = false;
		state.config.register.addresses.ownRelay = true;
		expect(await ask("ann")).toEqual({ names: { ann: person } });
	});

	it("ours only for who has none, and with the relay on", async () => {
		state.config.register.addresses.ownRelay = true;
		expect((await ask("ann")).relays[person]).toEqual(["wss://theirs.test"]);
		state.known = [];
		expect((await ask("ann")).relays[person]).toEqual(["wss://relay.one.test"]);
		state.relayOn = false;
		expect((await ask("ann")).relays).toBeUndefined();
	});

	it("the domain is the server, or the key of the settings", async () => {
		expect((await ask("_")).names).toEqual({ _: server });
		for (const key of [owner, owner.toUpperCase(), nip19.npubEncode(owner)]) {
			state.config.register.addresses.domainKey = key;
			expect((await ask("_")).names).toEqual({ _: owner });
		}
		state.config.register.addresses.domainKey = "nothing";
		expect((await ask("_")).names).toEqual({ _: server });
	});
});
