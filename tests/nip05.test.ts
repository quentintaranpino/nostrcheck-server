import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ cache: new Map<string, string>(), ages: [] as number[] }));
vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../src/lib/redis/client.js", () => ({ initRedis: async () => ({
	get: async (key: string) => state.cache.get(key) ?? null,
	set: async (key: string, value: string, { EX }: { EX: number }) => { state.cache.set(key, value); state.ages.push(EX); },
	del: async (key: string) => state.cache.delete(key),
}) }));
vi.mock("../src/lib/config/core.js", () => ({ getConfig: () => 300 }));
const lists = vi.hoisted(() => ({ readRelayList: vi.fn(), getOwnRelays: vi.fn() }));
vi.mock("../src/lib/relay/webevents.js", () => ({ readRelayList: lists.readRelayList }));
vi.mock("../src/lib/nostr/core.js", () => ({ getOwnRelays: lists.getOwnRelays }));

import { getAddressRelays, getWriteRelays } from "../src/lib/nostr/NIP05.js";

const key = "ab".repeat(32);
beforeEach(() => { vi.clearAllMocks(); state.cache.clear(); state.ages = []; });

describe("The relays of an address", () => {
	it("are the ones its person writes to", () => {
		expect(getWriteRelays([["r", "wss://one.test/"], ["r", "wss://two.test", "write"], ["r", "wss://three.test", "read"], ["r", "wss://one.test"], ["p", key]])).toEqual(["wss://one.test", "wss://two.test"]);
		for (const bad of ["ws://one.test", "https://one.test", "wss://localhost", "wss://me:pass@one.test", "nothing", ""]) expect(getWriteRelays([["r", bad]])).toEqual([]);
	});

	it("come from our relay, and are read once in a while", async () => {
		lists.readRelayList.mockResolvedValue([["r", "wss://one.test"]]);
		expect(await getAddressRelays(key)).toEqual(["wss://one.test"]);
		expect(await getAddressRelays(key)).toEqual(["wss://one.test"]);
		expect(lists.readRelayList).toHaveBeenCalledTimes(1);
		expect(lists.getOwnRelays).not.toHaveBeenCalled();
		expect(state.ages).toEqual([300]);
	});

	it("are asked to other relays behind the answer when ours has no list", async () => {
		lists.readRelayList.mockResolvedValue([]);
		lists.getOwnRelays.mockResolvedValue({ inbox: [], read: [], write: ["wss://far.test"] });
		expect(await getAddressRelays(key)).toEqual([]);
		await vi.waitFor(async () => expect(await getAddressRelays(key)).toEqual(["wss://far.test"]));
		expect(lists.getOwnRelays).toHaveBeenCalledTimes(1);
	});

	it("never stop the address from being answered", async () => {
		lists.readRelayList.mockRejectedValue(new Error("no"));
		expect(await getAddressRelays(key)).toEqual([]);
	});
});
