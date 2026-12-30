import { beforeAll, describe, expect, test } from "vitest";
import { configStore, defaultConfig } from "../src/interfaces/config.js";
import { getModules, isModuleEnabled, isPageShown } from "../src/lib/config/core.js";

describe("the modules that are on", () => {
	beforeAll(() => {
		configStore.global = structuredClone(defaultConfig) as any;
		for (const module of Object.values(configStore.global!.server.availableModules)) (module as { enabled: boolean }).enabled = false;
	});

	test("the ones of the server itself always, also where an old config has them off", () => {
		expect(getModules(null, true).map(module => module.name).sort()).toEqual(["admin", "domains", "logger", "security", "verify"]);
	});

	test("people can register without addresses, and a page goes with its modules or by itself", () => {
		const { server, appearance } = configStore.global as any;
		const modules = server.availableModules;
		modules.register.enabled = true;
		expect(isModuleEnabled("register", "")).toBe(true);
		expect(isPageShown("register", "")).toBe(true);
		expect(isPageShown("directory", "")).toBe(false);
		modules.nostraddress.enabled = true;
		expect(isPageShown("directory", "")).toBe(true);
		appearance.pages.register.enabled = false;
		expect(isPageShown("register", "")).toBe(false);
		expect(isModuleEnabled("register", "")).toBe(true);
	});
});
