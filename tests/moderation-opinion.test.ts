import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ engine: "llm", local: "UNSAFE", checked: "0", held: "", asked: [] as string[], events: [] as { eventtype: string; new_value?: string; reason?: string }[], updates: [] as string[] }));
vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../src/lib/config/core.js", () => ({ getConfig: (_: string, keys: string[]) => keys.at(-1) == "type" ? state.engine : true }));
vi.mock("../src/lib/media.js", () => ({ getFileUrl: () => "" }));
vi.mock("../src/lib/storage/core.js", () => ({ getFilePath: async () => "/file.png" }));
vi.mock("../src/lib/moderation/remote.js", () => ({ remoteEngineClassify: async () => ({ code: "1", description: "QUESTIONABLE" }) }));
vi.mock("../src/lib/moderation/local.js", () => ({ localEngineClassify: async () => ({ code: state.local == "SAFE" ? "0" : "2", description: state.local }) }));
vi.mock("../src/lib/moderation/contagion.js", () => ({ HELD_REASON: "held", isFlaggingVerdict: () => false, spreadContagion: vi.fn(), getSuspectHold: async () => ({ by: state.held, from: 0 }) }));
vi.mock("../src/lib/moderation/llm.js", () => ({ isModelSet: () => true, modelOf: () => ({ name: "a-model" }), askAboutFile: async (_: string, found: string) => { state.asked.push(found); return { answer: "SAFE", why: "A cat", problem: "" }; } }));
vi.mock("../src/lib/audit/core.js", () => ({ logAuditEvent: async (event: { eventtype: string }) => { state.events.push(event); } }));
vi.mock("../src/lib/database/core.js", () => ({
	dbMultiSelect: async () => [{ id: 1, filename: "file.png", active: 1, checked: state.checked, held: "0" }],
	dbUpdate: async (_: string, set: { checked: string }) => { state.updates.push(set.checked); return true; },
}));

import { moderateFile } from "../src/lib/moderation/core.js";

const look = async (): Promise<void> => {
	await moderateFile("mediafiles", "1", "");
	await new Promise(resolve => setTimeout(resolve, 30));
};

describe("the opinion of an AI model on a file", () => {
	beforeEach(() => Object.assign(state, { engine: "llm", local: "UNSAFE", checked: "0", held: "", asked: [], events: [], updates: [] }));

	it("is asked for what the server marks, and approves nothing", async () => {
		await look();
		expect(state.updates).toEqual(["2", "0"]);
		expect(state.asked).toHaveLength(1);
		expect(state.asked[0]).toContain("says UNSAFE");
		expect(state.events.map(event => event.eventtype)).toEqual(["classified", "opinion"]);
	});
	it("is not asked for what the server approves", async () => {
		state.local = "SAFE";
		await look();
		expect(state.updates).toEqual(["2", "1"]);
		expect(state.asked).toEqual([]);
	});
	it("is asked for a safe one that waits because of who sent it", async () => {
		Object.assign(state, { local: "SAFE", held: "pubkey" });
		await look();
		expect(state.asked[0]).toContain("other files marked");
	});
	it("is not asked once somebody decided, nor with only the model of the server", async () => {
		state.checked = "1";
		await look();
		Object.assign(state, { checked: "0", engine: "local" });
		await look();
		state.engine = "remote";
		await look();
		expect(state.asked).toEqual([]);
	});
});
