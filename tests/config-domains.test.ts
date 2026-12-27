import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ domains: [] as { id: string, domain: string }[], saved: [] as any[], global: [] as string[] }));

vi.mock("../src/lib/database/core.js", () => ({
	dbMultiSelect: async () => state.domains,
	dbSelect: async () => "",
	dbUpsert: async (_table: string, row: any) => { state.saved.push(row); return 1; },
}));
vi.mock("../src/lib/config/local.js", async original => ({ ...await original<object>(), updateLocalConfigKey: async (key: string) => { state.global.push(key); return true; } }));

// The setup file already loaded the config with the real local.js, which writes
// config/local.json: load it again to get the one above.
vi.resetModules();
const { configStore, getConfig, getModuleInfo, isModuleEnabled, isOwnHost, setConfig } = await import("../src/lib/config/core.js");
const { loadTenants } = await import("../src/lib/config/tenant.js");

const relayModule = (enabled: boolean) => ({ name: "relay", enabled, path: "/relay", methods: [], description: "" });

describe("settings per domain", () => {

	beforeEach(() => {
		state.saved = [];
		state.global = [];
		state.domains = [{ id: "1", domain: "site.test" }];
		configStore.global = { multiTenancy: true, server: { availableModules: { relay: relayModule(true) } }, register: { minUsernameLength: 4 } } as any;
		configStore.tenants = { "1": { server: { availableModules: { relay: { enabled: false } } } } };
		configStore.domainMap = { idToDomain: { "1": "site.test" }, domainToId: { "site.test": "1" } };
	});

	it("cdn. and relay. follow the module switches of their domain", () => {
		for (const host of ["site.test", "cdn.site.test", "relay.site.test", "Relay.Site.Test"]) expect(isModuleEnabled("relay", host)).toBe(false);
		expect(isModuleEnabled("relay", "relay.other.test")).toBe(true);
		expect(isModuleEnabled("relay", "")).toBe(true);
		expect(getModuleInfo("relay", "relay.site.test")?.path).toBe("/relay");
	});

	it("settings that could not be read are never saved over", async () => {
		configStore.tenants = {};
		state.domains = [{ id: "1", domain: "site.test", config: "{ broken" } as any];
		await loadTenants();
		expect(await setConfig("site.test", ["register", "minUsernameLength"], 9)).toBe(false);
		// The next reading brings them.
		state.domains = [{ id: "1", domain: "site.test", config: JSON.stringify({ register: { requireinvite: true } }) } as any];
		await loadTenants();
		expect(await setConfig("site.test", ["register", "minUsernameLength"], 9)).toBe(true);
		expect(JSON.parse(state.saved[0].config)).toEqual({ register: { requireinvite: true, minUsernameLength: 9 } });
	});

	it("only its own hosts are its own, whatever a request says", () => {
		configStore.global.server.host = "main.example:443";
		configStore.domainMap.domainToId["shop.example"] = "3";
		for (const host of ["shop.example", "relay.shop.example", "CDN.shop.example", "main.example", "relay.main.example", "localhost", "192.168.1.4", "umbrel.local"]) expect(isOwnHost(host), host).toBe(true);
		for (const host of ["evil.example", "shop.example.evil.example", "notmain.example", "8.8.8.8", ""]) expect(isOwnHost(host), host).toBe(false);
	});

	it("a domain added since the start keeps its own value", async () => {
		state.domains.push({ id: "2", domain: "new.test" });
		expect(await setConfig("new.test", ["register", "minUsernameLength"], 9)).toBe(true);
		expect(state.saved).toEqual([{ domainid: "2", config: JSON.stringify({ register: { minUsernameLength: 9 } }) }]);
		expect(state.global).toEqual([]);
		expect(getConfig(null, ["register", "minUsernameLength"])).toBe(4);
		expect(getConfig("new.test", ["register", "minUsernameLength"])).toBe(9);
	});

	it("an unknown domain saves nothing", async () => {
		expect(await setConfig("nope.test", ["register", "minUsernameLength"], 9)).toBe(false);
		expect(state.saved).toEqual([]);
		expect(state.global).toEqual([]);
		expect(getConfig(null, ["register", "minUsernameLength"])).toBe(4);
	});

	it("no domain is the global value", async () => {
		expect(await setConfig("", ["register", "minUsernameLength"], 5)).toBe(true);
		expect(state.global).toEqual(["register.minUsernameLength"]);
	});

	it("reloading drops the domains gone and keeps the settings in use", async () => {
		state.domains = [{ id: "1", domain: "renamed.test" }];
		await loadTenants();
		expect(configStore.domainMap.domainToId).toEqual({ "renamed.test": "1" });
		expect(isModuleEnabled("relay", "renamed.test")).toBe(false);
		// A failed query is not an empty list.
		state.domains = [];
		await loadTenants();
		expect(configStore.domainMap.domainToId).toEqual({ "renamed.test": "1" });
	});
});
