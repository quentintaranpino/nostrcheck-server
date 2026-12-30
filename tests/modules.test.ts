import { beforeAll, describe, expect, test } from "vitest";
import { configStore, defaultConfig } from "../src/interfaces/config.js";
import { getModules, isModuleEnabled } from "../src/lib/config/core.js";

describe("the modules that are on", () => {
	beforeAll(() => {
		configStore.global = structuredClone(defaultConfig) as any;
		for (const module of Object.values(configStore.global!.server.availableModules)) (module as { enabled: boolean }).enabled = false;
	});

	test("the ones of the server itself always, also where an old config has them off", () => {
		expect(getModules(null, true).map(module => module.name).sort()).toEqual(["admin", "domains", "logger", "security", "verify"]);
	});

	test("nobody registers a name while the addresses are off", () => {
		const modules = configStore.global!.server.availableModules as any;
		modules.register.enabled = true;
		expect(isModuleEnabled("register", "")).toBe(false);
		modules.nostraddress.enabled = true;
		expect(isModuleEnabled("register", "")).toBe(true);
		expect(modules.security.enabled).toBe(false);
	});
});
