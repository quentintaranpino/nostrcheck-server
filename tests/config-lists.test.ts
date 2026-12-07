import { describe, it, expect, afterAll } from "vitest";
import { configStore, getConfig, isConfigList, toConfigList } from "../src/lib/config/core.js";

describe("toConfigList", () => {
	it("keeps an array, trimmed and without empty items", () => {
		expect(toConfigList(["en", " es ", ""])).toEqual(["en", "es"]);
	});
	it("splits the text the settings page used to store", () => {
		expect(toConfigList("en, es,pt")).toEqual(["en", "es", "pt"]);
		expect(toConfigList("")).toEqual([]);
	});
	it("returns an empty list for anything else", () => {
		expect(toConfigList(undefined)).toEqual([]);
		expect(toConfigList(null)).toEqual([]);
		expect(toConfigList(5)).toEqual([]);
	});
});

describe("isConfigList", () => {
	it("is true only for keys whose default is an array", () => {
		expect(isConfigList(["relay", "tags"])).toBe(true);
		expect(isConfigList(["relay", "language_tags"])).toBe(true);
		expect(isConfigList(["relay", "description"])).toBe(false);
		expect(isConfigList(["relay"])).toBe(false);
		expect(isConfigList(["nope", "tags"])).toBe(false);
	});
});

describe("tenant list over a global list", () => {
	const saved = { global: configStore.global, tenants: configStore.tenants, domainMap: configStore.domainMap };
	configStore.global = { multiTenancy: true, relay: { language_tags: ["en", "es", "pt"], tags: ["t"] } };
	configStore.tenants = { "7": { relay: { language_tags: ["fr"], tags: [] } }, "8": { relay: { language_tags: "de,it" } } };
	configStore.domainMap = { idToDomain: { "7": "tenant.test", "8": "legacy.test" }, domainToId: { "tenant.test": "7", "legacy.test": "8" } };

	afterAll(() => {
		configStore.global = saved.global;
		configStore.tenants = saved.tenants;
		configStore.domainMap = saved.domainMap;
	});

	it("replaces the list instead of merging it by index", () => {
		expect(getConfig("tenant.test", ["relay", "language_tags"])).toEqual(["fr"]);
		expect(getConfig("tenant.test", ["relay"]).language_tags).toEqual(["fr"]);
	});
	it("inherits the global list when the tenant one is empty", () => {
		expect(getConfig("tenant.test", ["relay", "tags"])).toEqual(["t"]);
	});
	it("leaves the global list alone", () => {
		expect(getConfig(null, ["relay", "language_tags"])).toEqual(["en", "es", "pt"]);
	});
	it("reads a tenant list still stored as text", () => {
		expect(getConfig("legacy.test", ["relay", "language_tags"])).toEqual(["de", "it"]);
	});
});
