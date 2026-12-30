import type { Event } from "nostr-tools";
import { describe, expect, test, vi } from "vitest";

const kept = new Map<string, string>();
vi.mock("../src/lib/redis/client.js", () => ({ initRedis: async () => ({
	set: async (key: string, value: string) => kept.set(key, value),
	getJSON: async (key: string) => JSON.parse(kept.get(key) ?? "null"),
}) }));
vi.mock("../src/lib/database/core.js", () => ({ dbMultiSelect: async () => [{ hex: ANA }] }));
vi.mock("../src/lib/config/core.js", () => ({ getConfig: () => true, isModuleEnabled: () => true, isOwnHost: () => false }));
vi.mock("../src/lib/relay/bans.js", () => ({ getRelayBans: () => ({}) }));
vi.mock("../src/lib/nostr/core.js", () => ({ relays: [] }));
vi.mock("../src/lib/nostr/otherrelays.js", () => ({ openRelays: () => null }));
vi.mock("../src/lib/relay/webevents.js", () => ({ readConversation: async () => here }));
vi.mock("../src/lib/logger.js", () => ({ logger: { info: () => {}, error: () => {} } }));

const { bringNotes, getReady, getReadyBy, groupAnswers } = await import("../src/lib/readynotes.js");

const ANA = "a".repeat(64);
const now = Math.floor(Date.now() / 1000);
const id = (n: number): string => n.toString(16).padStart(64, "0");
const note = (n: number, tags: string[][] = [], pubkey: string = ANA): Event => ({ id: id(n), pubkey, kind: 1, created_at: now - 1000 + n, tags, content: `${n}`, sig: "" });
const here = [note(1), note(2, [["e", id(9), "", "root"]])];

describe("the notes brought ahead of time", () => {
	test("each note with what answers it, oldest first", () => {
		const groups = groupAnswers([id(1), id(2)], [note(4, [["e", id(1), "", "root"]]), note(3, [["e", id(1)]]), note(1), note(5, [["e", id(7)]])]);
		expect([...groups].map(([key, events]) => [key, events.map(event => event.content)])).toEqual([[id(1), ["1", "3", "4"]]]);
	});

	test("asks for ours, for the ones they answer and for what our people sent elsewhere", async () => {
		const asked: string[][] = [];
		const ask = async (filters: { authors?: string[], ids?: string[] }[]): Promise<Event[]> => {
			if (filters[0].authors) return [note(6)];
			asked.push(filters[2].ids ?? []);
			return [note(9, [], "b".repeat(64)), note(10, [["e", id(6)]])];
		};
		await bringNotes({ ask, alive: () => 1, close: () => {} }, true);
		expect(asked).toEqual([[id(6), id(2), id(9), id(1)]]);
		expect((await getReadyBy(ANA)).map(event => event.content)).toEqual(["6"]);
		expect((await getReady([id(9), id(6), id(1)])).map(event => event.content)).toEqual(["9", "10"]);
	});
});
