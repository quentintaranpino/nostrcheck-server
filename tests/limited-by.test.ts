import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../src/lib/database/core.js", () => ({}));
vi.mock("../src/lib/redis/client.js", () => ({ initRedis: async () => ({}) }));
vi.mock("../src/lib/config/core.js", () => ({ getConfig: () => 100, isModuleEnabled: () => true }));

import { limitedBy } from "../src/lib/security/ips.js";

describe("what the limits count", () => {
	it("an IPv4 as it is", () => { expect(limitedBy("203.0.113.7")).toBe("203.0.113.7"); });

	it("the whole /64 of an IPv6, however it is written", () => {
		const home = limitedBy("2001:db8:1:2:aaaa:bbbb:cccc:dddd");
		expect(home).toBe("2001:db8:1:2::/64");
		expect(limitedBy("2001:0DB8:0001:0002::1")).toBe(home);
		expect(limitedBy("2001:db8:1:3::1")).not.toBe(home);
		expect(limitedBy("2001:db8::1")).toBe("2001:db8:0:0::/64");
		expect(limitedBy("")).toBe("");
	});
});
