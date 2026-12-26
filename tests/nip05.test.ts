import { afterEach, describe, expect, test, vi } from "vitest";
import { isAddress, keyOfAddress } from "../src/client/lib/nip05.js";
import { homeMesh } from "../src/lib/frontend/mesh.js";

const KEY = "a".repeat(64);
const answer = (body: unknown) => vi.stubGlobal("fetch", vi.fn(async () => ({ json: async () => body })));

describe("a Nostr address instead of a key", () => {
	afterEach(() => vi.unstubAllGlobals());

	test("what looks like one", () => {
		for (const good of ["quentin@nostrcheck.me", "_@some-site.co.uk", "A.b-c@x.io"]) expect(isAddress(good)).toBe(true);
		for (const bad of ["npub1abc", KEY, "a@b", "a@b.c/d", "a b@c.io", "@c.io", ""]) expect(isAddress(bad)).toBe(false);
	});

	test("the key its domain gives, asked in lower case", async () => {
		vi.stubGlobal("location", { hostname: "nostrcheck.me" });
		answer({ names: { quentin: KEY } });
		expect(await keyOfAddress("Quentin@other.site")).toBe(KEY);
		expect(fetch).toHaveBeenCalledWith("https://other.site/.well-known/nostr.json?name=quentin", expect.anything());
		await keyOfAddress("quentin@nostrcheck.me");
		expect(fetch).toHaveBeenLastCalledWith("/.well-known/nostr.json?name=quentin", expect.anything());
	});

	test("nothing when it isn't there or isn't a key", async () => {
		vi.stubGlobal("location", { hostname: "nostrcheck.me" });
		for (const body of [{}, { names: {} }, { names: { quentin: "npub1x" } }, null]) { answer(body); expect(await keyOfAddress("quentin@other.site")).toBe(""); }
	});
});

test("the network of the home is the same for a site, and drawn once", () => {
	const services = [{ key: "relay", proto: "Relay" }, { key: "media", proto: "Blossom" }];
	const mesh = homeMesh("nostrcheck.me", services);
	expect(homeMesh("nostrcheck.me", services)).toBe(mesh);
	expect(homeMesh("other.site", services).nodes).not.toEqual(mesh.nodes);
	expect(mesh.nodes.length).toBeGreaterThan(200);
	expect(mesh.strands.length).toBe(2);
});
