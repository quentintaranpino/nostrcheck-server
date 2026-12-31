import { beforeEach, describe, expect, test, vi } from "vitest";
import { nip19 } from "nostr-tools";

const state = vi.hoisted(() => ({ open: ["one.test", "two.test"] as string[] }));
vi.mock("../src/lib/logger.js", () => ({ logger: { error: vi.fn() } }));
vi.mock("../src/lib/domains.js", () => ({ getDomains: async () => ({ "one.test": { minUsernameLength: 3, maxUsernameLength: 20, freeGB: 2 }, "two.test": { requireinvite: true } }) }));
vi.mock("../src/lib/config/core.js", () => ({ getConfig: () => "0.0.0", isModuleEnabled: (name: string, domain: string) => name != "register" || state.open.includes(domain) }));
vi.mock("../src/lib/accounts.js", () => ({ getAddressKey: async (name: string) => name == "ann" ? "ab".repeat(32) : "" }));
vi.mock("../src/lib/offers.js", () => ({ priceOf: () => 1000, checkName: async (name: string, domain: string) => domain == "one.test" ? { available: true, price: 1000 } : { available: false, price: 1000 } }));

import { answerMcp } from "../src/lib/mcp.js";

const VERSION = "io.modelcontextprotocol/protocolVersion";
const ask = (method: string, params: any = {}, headers: Record<string, string> = {}, id: unknown = 1) =>
	answerMcp({ jsonrpc: "2.0", id, method, params }, name => headers[name], "one.test") as Promise<any>;
const modern = (method: string, params: any = {}, headers: Record<string, string> = {}) =>
	ask(method, { ...params, _meta: { [VERSION]: "2026-07-28" } }, { "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...(params.name ? { "mcp-name": params.name } : {}), ...headers });
const call = async (name: string, args: any = {}) => (await ask("tools/call", { name, arguments: args })).body.result;

beforeEach(() => { state.open = ["one.test", "two.test"]; });

describe("the protocol", () => {
	test("greets the assistants of before, with their version or the last one with a greeting", async () => {
		expect((await ask("initialize", { protocolVersion: "2025-06-18" })).body.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "nostrcheck-server" } });
		expect((await ask("initialize", { protocolVersion: "1999-01-01" })).body.result.protocolVersion).toBe("2025-11-25");
		expect(await answerMcp({ jsonrpc: "2.0", method: "notifications/initialized" }, () => undefined, "one.test")).toEqual({ status: 202 });
		expect((await ask("ping")).body.result).toEqual({});
	});

	test("answers the ones of now without a greeting", async () => {
		expect((await modern("server/discover")).body.result).toMatchObject({ resultType: "complete", supportedVersions: expect.arrayContaining(["2026-07-28"]), capabilities: { tools: {} }, cacheScope: "public" });
		const list = (await modern("tools/list")).body.result;
		expect(list.ttlMs).toBeGreaterThan(0);
		for (const tool of list.tools) expect(tool.annotations.readOnlyHint).toBe(true);
		expect((await modern("tools/call", { name: "check_name", arguments: { name: "maria" } })).body.result).toMatchObject({ resultType: "complete", isError: false });
		expect((await modern("initialize")).status).toBe(404);
	});

	test("refuses headers that don't match, versions it doesn't know and what isn't a request", async () => {
		expect((await modern("tools/list", {}, { "mcp-method": "ping" })).body.error.code).toBe(-32020);
		expect((await modern("tools/call", { name: "check_name" }, { "mcp-name": "other" })).body.error.code).toBe(-32020);
		const old = await ask("tools/list", { _meta: { [VERSION]: "2030-01-01" } }, { "mcp-protocol-version": "2030-01-01" });
		expect([old.status, old.body.error.code]).toEqual([400, -32022]);
		for (const body of [null, [], "hi", { id: 1, method: "ping" }, { jsonrpc: "2.0", id: {}, method: "ping" }]) expect((await answerMcp(body, () => undefined, "one.test")).status).toBe(400);
		expect((await ask("nothing")).body.error.code).toBe(-32601);
		for (const name of ["nothing", "constructor", "__proto__"]) expect((await ask("tools/call", { name })).body.error.code).toBe(-32602);
	});
});

describe("what it can be asked", () => {
	test("names, only on the domains that take registrations, with the link and never registering", async () => {
		const { names } = (await call("check_name", { name: " Maria " })).structuredContent;
		expect(names[0]).toEqual({ address: "maria@one.test", available: true, price_sats: 1000, register: "https://one.test/register?name=maria&domain=one.test" });
		expect(names[1]).toMatchObject({ available: false, reason: "Somebody has it" });
		state.open = ["one.test"];
		expect((await call("check_name", { name: "maria", domain: "two.test" })).isError).toBe(true);
		expect((await call("list_domains")).structuredContent.domains.map((domain: any) => domain.domain)).toEqual(["one.test"]);
	});

	test("whose an address is, only of this server", async () => {
		expect((await call("look_up_address", { address: "Ann@one.test" })).structuredContent).toMatchObject({ hex: "ab".repeat(32), profile: "https://one.test/u/ann" });
		for (const address of ["bob@one.test", "ann@elsewhere.test", "ann"]) expect((await call("look_up_address", { address })).isError, address).toBe(true);
	});

	test("public keys, and a secret one never comes back", async () => {
		const hex = "ab".repeat(32), npub = nip19.npubEncode(hex);
		for (const key of [hex, npub, `nostr:${npub}`]) expect((await call("convert_key", { key })).structuredContent).toEqual({ npub, hex });
		const nsec = nip19.nsecEncode(new Uint8Array(32).fill(7));
		for (const key of [nsec, nsec.toUpperCase(), `https://x.test/${nsec}`]) {
			const answer = await call("convert_key", { key });
			expect(answer.isError).toBe(true);
			expect(JSON.stringify(answer).toLowerCase()).not.toContain(nsec);
		}
	});

	test("arguments that are missing, unknown or too long are told, not run", async () => {
		for (const args of [{}, { name: 5 }, { name: "a", other: "b" }, { name: "a".repeat(501) }]) expect((await call("check_name", args)).isError).toBe(true);
	});
});
