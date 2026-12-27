import { describe, expect, it, vi } from "vitest";
import type { IncomingMessage } from "http";
import { LAND } from "../src/client/lib/world.js";

// Unit test: no Redis or database needed.
vi.mock("../src/lib/redis/client.js", () => ({ initRedis: vi.fn(async () => ({})) }));
vi.mock("../src/lib/security/banned.js", () => ({}));
vi.mock("../src/lib/security/domain.js", () => ({}));
vi.mock("../src/lib/config/core.js", () => ({ getConfig: vi.fn(), isModuleEnabled: vi.fn() }));
vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../src/lib/database/core.js", () => ({}));

const { getCountry } = await import("../src/lib/security/ips.js");

const from = (peer: string, country?: string) => getCountry({ socket: { remoteAddress: peer }, headers: { "cf-ipcountry": country } } as unknown as IncomingMessage);

describe("country of a connection", () => {
	it("is the one Cloudflare says", () => {
		expect(from("127.0.0.1", "ES")).toBe("ES");
		expect(from("::ffff:172.18.0.2", "T1")).toBe("T1");
	});
	it("is not known without the header, or when Cloudflare doesn't know", () => {
		expect(from("127.0.0.1")).toBe("");
		expect(from("127.0.0.1", "XX")).toBe("");
		expect(from("127.0.0.1", "<b>")).toBe("");
		expect(from("127.0.0.1", "__proto__")).toBe("");
	});
	it("is not believed from somebody who reaches the server directly", () => {
		expect(from("8.8.8.8", "ES")).toBe("");
	});
});

describe("map of the connections", () => {
	it("has every country by the code in use, with its shape", () => {
		for (const code of ["DE", "YE", "VN", "ZW", "RS", "GB", "FR", "US", "ES", "RU"]) expect(LAND[code]).toMatch(/^M\d+ \d+l/);
		for (const code of Object.keys(LAND)) expect(Intl.getCanonicalLocales(`und-${code}`)[0]).toBe(`und-${code}`);
	});
});
