import { describe, test, expect, vi } from "vitest";

// Unit tests: no running server, Redis or database needed.
vi.mock("../lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../lib/redis/client.js", () => ({ initRedis: vi.fn(async () => ({ setNX: vi.fn(async () => true) })) }));
vi.mock("../lib/database/core.js", () => ({ dbMultiSelect: vi.fn(async () => []) }));
vi.mock("../lib/authorization.js", () => ({ isPubkeyValid: vi.fn(async () => true) }));
vi.mock("../lib/security/ips.js", () => ({ getClientInfo: () => ({ ip: "127.0.0.1" }) }));

import { isCreatedAtValid, hasEndpointVerb, isServerTagValid, getReplayTarget, getReplayKey, getReplayBlob, getReplayTTL } from "../lib/blossom/BUD11.js";

describe("BUD-11 token checks", () => {

	test("created_at allows 30 s of clock skew and no maximum age", () => {
		const now = 1_800_000_000;
		expect(isCreatedAtValid(now, now)).toBe(true);
		expect(isCreatedAtValid(now - 3600 * 24 * 30, now)).toBe(true);
		expect(isCreatedAtValid(now + 30, now)).toBe(true);
		expect(isCreatedAtValid(now + 31, now)).toBe(false);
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
		// An http(s) origin of ours is tolerated; anything else beyond the bare domain is not.
		expect(isServerTagValid([["server", "https://nostrcheck.me"]], hosts)).toBe(true);
		expect(isServerTagValid([["server", "https://cdn.nostrcheck.me/"]], hosts)).toBe(true);
		expect(isServerTagValid([["server", "https://other.example"]], hosts)).toBe(false);
		expect(isServerTagValid([["server", "https://nostrcheck.me/upload"]], hosts)).toBe(false);
		expect(isServerTagValid([["server", "https://nostrcheck.me:443"]], hosts)).toBe(false);
		expect(isServerTagValid([["server", "nostrcheck.me:443"]], hosts)).toBe(false);
		expect(isServerTagValid([["server", "NOSTRCHECK.ME"]], hosts)).toBe(false);
		expect(isServerTagValid([["server", "other.example,nostrcheck.me"]], hosts)).toBe(false);
		expect(isServerTagValid([["server", ""]], hosts)).toBe(false);
	});

	test("replay target: lowercase, no base prefix, extension or query", () => {
		const sha = "B".repeat(64);
		const lower = "b".repeat(64);
		expect(getReplayTarget(`/${sha}`)).toEqual(`/${lower}`);
		expect(getReplayTarget(`/${lower}.pdf`)).toEqual(`/${lower}`);
		expect(getReplayTarget(`/api/v2/media/${lower}.png`)).toEqual(`/${lower}`);
		expect(getReplayTarget("/api/v2/media/upload")).toEqual("/upload");
		expect(getReplayTarget("/upload/", { x: "1" })).toEqual("/upload");
		expect(getReplayTarget("/api/v2/media")).toEqual("/media");
		expect(getReplayTarget("/media")).toEqual("/media");
		expect(getReplayTarget(`/list/${lower}`, { cursor: "1", limit: "5", since: "9" })).toEqual(`/list/${lower}?cursor=1&limit=5`);
	});

	test("replay key is scoped to method and target", () => {
		const id = "a".repeat(64);
		expect(getReplayKey(id, "DELETE", "/" + "1".repeat(64))).not.toEqual(getReplayKey(id, "DELETE", "/" + "2".repeat(64)));
		expect(getReplayKey(id, "PUT", "/upload")).not.toEqual(getReplayKey(id, "HEAD", "/upload"));
		expect(getReplayKey(id, "PUT", "/upload")).toEqual(getReplayKey(id, "PUT", "/upload"));
		expect(getReplayKey(id, "PUT", "/upload").startsWith(`auth:seen:${id}:`)).toBe(true);
	});

	test("replay blob: the body decides, and a single x tag ignores the source URL", () => {
		const a = "a".repeat(64);
		const b = "b".repeat(64);
		expect(getReplayBlob([a, b], b, "")).toEqual(b);
		expect(getReplayBlob([a, b], "", `https://x.example/${b}.png`)).toEqual(b);
		expect(getReplayBlob([a, b], "", "https://x.example/file.png")).toEqual("");
		expect(getReplayBlob([a, b], "", `https://x.example/${"c".repeat(64)}`)).toEqual("");
		expect(getReplayBlob([a], "", `https://x.example/${b}`)).toEqual(a);
		expect(getReplayBlob([a, a.toUpperCase()], "", "https://x.example/1")).toEqual(a);
	});

	test("replay memory outlives the token", () => {
		const now = 1_800_000_000;
		const day = 60 * 60 * 24;
		expect(getReplayTTL(now, now + 300, now)).toEqual(301);
		// Signed 30 s ahead with a far expiration: accepted until created_at + 24 h.
		expect(getReplayTTL(now + 30, now + day * 30, now)).toEqual(day + 31);
		expect(getReplayTTL(now, now + 300.5, now)).toEqual(302);
		expect(getReplayTTL(now - day, now, now)).toEqual(1);
	});

});
