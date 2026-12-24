import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ deleted: [] as string[] }));
vi.mock("../src/lib/redis/client.js", () => ({ initRedis: async () => ({ del: async (key: string) => { state.deleted.push(key); return true; } }) }));
vi.mock("../src/lib/database/core.js", () => ({ dbMultiSelect: async () => [{ username: "Bob", domain: "one.test" }, { username: "bob", domain: "two.test" }] }));

import { clearLightningCache, isLightningAddress, lightningCacheKey } from "../src/lib/lightning.js";

describe("Lightning addresses", () => {
	it("clears the redirect on every domain of the key, whatever the case it was asked with", async () => {
		await clearLightningCache("a".repeat(64));
		expect(state.deleted).toEqual([lightningCacheKey("bob", "one.test"), lightningCacheKey("BOB", "Two.test")]);
	});
	it("takes name@host and nothing else", () => {
		for (const good of ["me@getalby.com", "a.b+tips@wallet.co.uk", "me@node.test:8443"]) expect(isLightningAddress(good)).toBe(true);
		for (const bad of ["", "YourRealLightningAddress", "me@", "@host.com", "me@host.com/x?y=", "me@host", "a@b.com@c.com", "me@host.com#"]) expect(isLightningAddress(bad)).toBe(false);
	});
});
