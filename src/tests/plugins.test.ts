import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const folder = fs.mkdtempSync(path.join(os.tmpdir(), "nc-plugins-"));
const state: { list: Record<string, { enabled: boolean }>, module: boolean } = { list: {}, module: true };

vi.mock("../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../lib/nostr/NIP01.js", () => ({}));
vi.mock("../lib/nostr/NIP19.js", () => ({}));
vi.mock("../lib/register.js", () => ({}));
vi.mock("../lib/redis/client.js", () => ({ initRedis: async () => ({}) }));
vi.mock("../lib/storage/local.js", () => ({ getLocalFolder: (p: string) => p }));
vi.mock("../lib/config/core.js", () => ({
	getConfig: (_tenant: string | null, key: string[]) => key[1] == "path" ? folder : state.list,
	getFullConfig: () => ({}),
	getTenants: () => [{ id: "1", domain: "example.com" }],
	isModuleEnabled: () => state.module,
}));

import { executePlugins, initAllPlugins, listPlugins } from "../lib/plugins/core.js";

const write = (name: string, module: string, body: string, order = 0): void =>
	fs.writeFileSync(path.join(folder, `${name}.js`), `export default () => ({ order: ${order}, name: 'whatever', module: '${module}', execute: async (input) => { ${body} } });`);
const ask = (module: string, host = "example.com") => executePlugins({ module, pubkey: "aa" }, host);

describe("plugins", () => {
	beforeEach(() => {
		for (const file of fs.readdirSync(folder)) fs.rmSync(path.join(folder, file));
		state.list = {};
		state.module = true;
	});
	afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

	it("lists the files of the folder without running the ones nobody switched on", async () => {
		(globalThis as any).ran = false;
		fs.writeFileSync(path.join(folder, "fresh.js"), "globalThis.ran = true; export default () => ({});");
		fs.writeFileSync(path.join(folder, "bad name.js"), "");
		await initAllPlugins();
		expect(await listPlugins("example.com")).toEqual([{ name: "fresh", module: "", order: 0, enabled: false }]);
		expect((globalThis as any).ran).toBe(false);
		expect(await ask("relay")).toBe(true);
	});
	it("runs the enabled ones, also on the subdomains of the domain", async () => {
		write("no", "media", "return false;");
		state.list = { no: { enabled: true } };
		await initAllPlugins();
		for (const host of ["example.com", "cdn.example.com", "other.org"]) expect(await ask("media", host)).toBe(false);
		expect(await ask("relay")).toBe(true);
		state.list = { no: { enabled: false } };
		await initAllPlugins();
		expect(await ask("media")).toBe(true);
	});
	it("runs everywhere without a module", async () => {
		write("all", "", "return false;");
		state.list = { all: { enabled: true } };
		await initAllPlugins();
		expect([await ask("media"), await ask("relay")]).toEqual([false, false]);
		state.module = false;
		expect(await ask("media")).toBe(true);
	});
	it("takes an error as a no, whatever comes after", async () => {
		write("throws", "relay", "throw new Error('x');", 1);
		write("yes", "relay", "return true;", 2);
		state.list = { throws: { enabled: true }, yes: { enabled: true } };
		await initAllPlugins();
		expect(await ask("relay")).toBe(false);
	});
	it("doesn't let content through when an enabled plugin can't load", async () => {
		fs.writeFileSync(path.join(folder, "broken.js"), "this is not javascript");
		state.list = { broken: { enabled: true }, gone: { enabled: true } };
		await initAllPlugins();
		expect(await listPlugins("example.com")).toMatchObject([{ name: "broken", enabled: true }]);
		expect(await ask("relay")).toBe(false);
	});
	it("doesn't wait for a plugin that never answers", async () => {
		write("hangs", "relay", "return new Promise(() => {});");
		state.list = { hangs: { enabled: true } };
		await initAllPlugins();
		vi.useFakeTimers();
		const answer = ask("relay");
		await vi.advanceTimersByTimeAsync(10001);
		expect(await answer).toBe(false);
		vi.useRealTimers();
	});
});
