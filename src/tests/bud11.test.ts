import { describe, test, expect, vi } from "vitest";

// Unit tests: no running server, Redis or database needed.
vi.mock("../lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../lib/redis/client.js", () => ({ initRedis: vi.fn(async () => ({ setNX: vi.fn(async () => true) })) }));
vi.mock("../lib/authorization.js", () => ({ isPubkeyValid: vi.fn(async () => true) }));
vi.mock("../lib/security/ips.js", () => ({ getClientInfo: () => ({ ip: "127.0.0.1" }) }));

import { isCreatedAtValid, hasEndpointVerb, isServerTagValid, getReplayKey } from "../lib/blossom/BUD11.js";

describe("BUD-11 token checks", () => {

	test("created_at must be in the past, with no future allowance and no maximum age", () => {
		const now = 1_800_000_000;
		expect(isCreatedAtValid(now, now)).toBe(true);
		expect(isCreatedAtValid(now - 3600 * 24 * 30, now)).toBe(true);
		expect(isCreatedAtValid(now + 1, now)).toBe(false);
		expect(isCreatedAtValid(now + 30, now)).toBe(false);
		expect(isCreatedAtValid(Number.NaN, now)).toBe(false);
	});

	test("t must be exactly the endpoint verb, in any t tag", () => {
		expect(hasEndpointVerb([["t", "upload"]], "upload")).toBe(true);
		expect(hasEndpointVerb([["t", "get"], ["t", "media"]], "media")).toBe(true);
		// No more upload standing in for media.
		expect(hasEndpointVerb([["t", "upload"]], "media")).toBe(false);
		expect(hasEndpointVerb([["t", "mirror"]], "upload")).toBe(false);
		expect(hasEndpointVerb([["t", "Upload"]], "upload")).toBe(false);
		expect(hasEndpointVerb([["x", "upload"]], "upload")).toBe(false);
		expect(hasEndpointVerb([], "upload")).toBe(false);
	});

	test("server tag: absent is valid, otherwise a lowercase domain that is ours", () => {
		const hosts = ["cdn.nostrcheck.me", "nostrcheck.me"];
		expect(isServerTagValid([["t", "upload"]], hosts)).toBe(true);
		expect(isServerTagValid([["server", "nostrcheck.me"]], hosts)).toBe(true);
		expect(isServerTagValid([["server", "cdn.nostrcheck.me"]], ["nostrcheck.me"])).toBe(true);
		expect(isServerTagValid([["server", "nostrcheck.me"]], ["cdn.nostrcheck.me"])).toBe(true);
		expect(isServerTagValid([["server", "other.example"], ["server", "nostrcheck.me"]], hosts)).toBe(true);
		expect(isServerTagValid([["server", "other.example"]], hosts)).toBe(false);
		// Domain name only: no URLs, ports, uppercase or comma lists.
		expect(isServerTagValid([["server", "https://nostrcheck.me"]], hosts)).toBe(false);
		expect(isServerTagValid([["server", "nostrcheck.me:443"]], hosts)).toBe(false);
		expect(isServerTagValid([["server", "NOSTRCHECK.ME"]], hosts)).toBe(false);
		expect(isServerTagValid([["server", "other.example,nostrcheck.me"]], hosts)).toBe(false);
		expect(isServerTagValid([["server", ""]], hosts)).toBe(false);
	});

	test("replay key is scoped to method and URL", () => {
		const id = "a".repeat(64);
		expect(getReplayKey(id, "DELETE", "/" + "1".repeat(64))).not.toEqual(getReplayKey(id, "DELETE", "/" + "2".repeat(64)));
		expect(getReplayKey(id, "GET", "/list/p?cursor=1")).not.toEqual(getReplayKey(id, "GET", "/list/p?cursor=2"));
		expect(getReplayKey(id, "PUT", "/upload")).not.toEqual(getReplayKey(id, "HEAD", "/upload"));
		expect(getReplayKey(id, "PUT", "/upload")).toEqual(getReplayKey(id, "PUT", "/upload"));
		expect(getReplayKey(id, "PUT", "/upload").startsWith(`auth:seen:${id}:`)).toBe(true);
	});

});
