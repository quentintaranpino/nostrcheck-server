import { beforeEach, describe, expect, test, vi } from "vitest";

const open = vi.hoisted(() => ({ domains: ["one.test"] as string[], nostraddress: true }));
vi.mock("../src/lib/domains.js", () => ({ getDomains: async () => ({ "one.test": {}, "two.test": {} }) }));
vi.mock("../src/lib/config/core.js", () => ({
	getConfig: () => "0.0.0",
	isModuleEnabled: (name: string, domain: string) => name == "register" ? open.domains.includes(domain) : open.nostraddress,
}));

import fs from "fs";
import { registerSpec } from "../src/lib/openapi.js";

describe("the description of the registration for programs", () => {
	beforeEach(() => { open.domains = ["one.test"]; open.nostraddress = true; });

	test("offers the domains that take registrations, and nothing when there is none", async () => {
		const spec = JSON.stringify(await registerSpec("one.test"));
		expect(spec).toContain('"enum":["one.test"]');
		expect(spec).not.toContain("two.test");
		open.domains = [];
		expect(await registerSpec("one.test")).toBe(null);
	});

	test("leaves the lookup out when the addresses are off", async () => {
		expect(Object.keys((await registerSpec("one.test"))!.paths as object)).toContain("/.well-known/nostr.json");
		open.nostraddress = false;
		expect(Object.keys((await registerSpec("one.test"))!.paths as object)).not.toContain("/.well-known/nostr.json");
	});

	test("every path is in the documentation, with its own name, and every reference exists", async () => {
		const spec = (await registerSpec("one.test"))! as any, api = fs.readFileSync("docs/api.md", "utf8");
		for (const path of Object.keys(spec.paths)) expect(api, path).toContain(path);
		const ids = Object.values(spec.paths).flatMap((path: any) => Object.values(path).map((call: any) => call.operationId));
		expect(new Set(ids).size).toBe(ids.length);
		for (const [, name] of JSON.stringify(spec).matchAll(/#\/components\/schemas\/(\w+)/g)) expect(spec.components.schemas[name]).toBeDefined();
	});
});
