import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateSecretKey, getPublicKey, nip04, nip17 } from "nostr-tools";
import { bytesToHex } from "@noble/hashes/utils";

const state = vi.hoisted(() => ({ lists: [] as any[], published: [] as { relay: string, event: any }[], down: new Set<string>(), secret: "" }));

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../src/lib/config/core.js", () => ({ getConfig: () => state.secret }));
vi.mock("dns", () => ({ default: { promises: { lookup: async (host: string) => [{ address: host.startsWith("inside") ? "10.0.0.5" : "93.184.216.34", family: 4 }] } } }));
vi.mock("nostr-tools/pool", () => ({
	useWebSocketImplementation: vi.fn(),
	SimplePool: class {
		querySync = async () => state.lists;
		publish = (relays: string[], event: any) => relays.map(async relay => {
			if (state.down.has(relay)) throw new Error("down");
			state.published.push({ relay, event });
			return "";
		});
	},
}));

import { deliverMessage, sendMessage } from "../src/lib/nostr/NIP04.js";
import { relays } from "../src/lib/nostr/core.js";

const server = generateSecretKey();
const person = generateSecretKey();
const KEY = getPublicKey(person);
const list = (kind: number, tags: string[][], created_at = 1): any => ({ kind, tags, created_at });
const kinds = (relay: string): number[] => state.published.filter(item => item.relay == relay).map(item => item.event.kind).sort((a, b) => a - b);

describe("direct messages", () => {

	beforeEach(() => {
		state.secret = bytesToHex(server);
		state.lists = [];
		state.published = [];
		state.down.clear();
	});

	it("reaches a new key in both formats, on every common relay", async () => {
		const sent = await deliverMessage("hello", KEY, "");
		expect(sent).toEqual(relays.map(relay => ({ relay, ok: true })));
		for (const relay of relays) expect(kinds(relay)).toEqual([4, 1059]);
		const old = state.published.find(item => item.event.kind == 4)!.event;
		expect(await nip04.decrypt(person, getPublicKey(server), old.content)).toBe("hello");
		expect(nip17.unwrapEvent(state.published.find(item => item.event.kind == 1059)!.event, person).content).toBe("hello");
	});

	it("goes only to the inbox of who has one", async () => {
		state.lists = [list(10050, [["relay", "wss://old.test"]]), list(10050, [["relay", "wss://inbox.test/"]], 2)];
		expect(await deliverMessage("hello", KEY, "")).toEqual([{ relay: "wss://inbox.test", ok: true }]);
		expect(state.published.map(item => item.event.kind)).toEqual([1059]);
	});

	it("falls back to the common relays and the ones they read when the inbox is down", async () => {
		state.lists = [list(10050, [["relay", "wss://inbox.test"]]), list(10002, [["r", "wss://read.test"], ["r", "wss://write.test", "write"]])];
		state.down.add("wss://inbox.test");
		const sent = await deliverMessage("hello", KEY, "");
		expect(sent[0]).toEqual({ relay: "wss://inbox.test", ok: false });
		expect(kinds("wss://read.test")).toEqual([4, 1059]);
		expect(kinds("wss://write.test")).toEqual([]);
	});

	it("never connects to an address inside the network", async () => {
		state.lists = [list(10002, [["r", "wss://inside.test"], ["r", "wss://127.0.0.1:6379"], ["r", "ws://plain.test"], ["r", "nonsense"], ["r", "wss://[::1]"]])];
		expect((await deliverMessage("hello", KEY, "")).map(item => item.relay)).toEqual(relays);
	});

	it("says so when no relay takes it", async () => {
		relays.forEach(relay => state.down.add(relay));
		expect(await sendMessage("hello", KEY, "")).toBe(false);
	});
});
