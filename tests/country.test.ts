import { describe, expect, it, vi } from "vitest";
import type { IncomingMessage } from "http";
import { pickConnections } from "../src/lib/relay/connections.js";
import { LAND } from "../src/client/lib/world.js";

// Unit test: no Redis or database needed.
vi.mock("../src/lib/redis/client.js", () => ({ initRedis: vi.fn(async () => ({})) }));
vi.mock("../src/lib/security/banned.js", () => ({}));
vi.mock("../src/lib/security/domain.js", () => ({}));
vi.mock("../src/lib/config/core.js", () => ({ getConfig: vi.fn(), isModuleEnabled: vi.fn() }));
vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../src/lib/database/core.js", () => ({}));

const { getCountry, getWorkerSite } = await import("../src/lib/security/ips.js");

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

describe("site of a Cloudflare Worker", () => {
	const site = (peer: string, ip: string, worker?: string) => getWorkerSite({ socket: { remoteAddress: peer }, headers: { "cf-connecting-ip": ip, "cf-worker": worker } } as unknown as IncomingMessage);
	const shared = "2a06:98c0:3600::103";

	it("is told apart from the others at the same address", () => {
		expect(site("127.0.0.1", shared, "Example.com")).toBe("example.com");
		expect(site("127.0.0.1", shared, "someone.workers.dev")).toBe("someone.workers.dev");
	});
	it("is not believed from any other address", () => {
		expect(site("127.0.0.1", "203.0.113.7", "example.com")).toBe("");
		expect(site("8.8.8.8", shared, "example.com")).toBe("");
		expect(site("127.0.0.1", shared)).toBe("");
		expect(site("127.0.0.1", shared, "a b")).toBe("");
	});
});

describe("connections an admin asks for", () => {
	const row = (ip: string, country: string, reqcount: number, domain: string = "a.test") => ({ ip, country, reqcount, domain, banned: false, domainId: 1, comments: "" });
	const rows = [row("10.0.0.9", "ES", 9), row("10.0.0.10", "DE", 100), row("10.0.0.2", "", 20, "b.test")];
	const ips = (query: object) => pickConnections(rows, query).map(item => item.ip);

	it("by country, the unknown ones too", () => {
		expect(ips({ country: "DE" })).toEqual(["10.0.0.10"]);
		expect(ips({ country: "XX" })).toEqual(["10.0.0.2"]);
		expect(ips({ country: "FR" })).toEqual([]);
	});
	it("by words, and in order without touching the list", () => {
		expect(ips({ search: "B.TEST" })).toEqual(["10.0.0.2"]);
		expect(ips({ sort: "reqcount", order: "DESC" })).toEqual(["10.0.0.10", "10.0.0.2", "10.0.0.9"]);
		expect(ips({ sort: "ip", order: "asc" })).toEqual(["10.0.0.2", "10.0.0.9", "10.0.0.10"]);
		expect(ips({ sort: "constructor" })).toEqual(["10.0.0.9", "10.0.0.10", "10.0.0.2"]);
	});
});

describe("map of the connections", () => {
	it("has every country by the code in use, with its shape", () => {
		for (const code of ["DE", "YE", "VN", "ZW", "RS", "GB", "FR", "US", "ES", "RU"]) expect(LAND[code]).toMatch(/^M\d+ \d+l/);
		for (const code of Object.keys(LAND)) expect(Intl.getCanonicalLocales(`und-${code}`)[0]).toBe(`und-${code}`);
	});
});
