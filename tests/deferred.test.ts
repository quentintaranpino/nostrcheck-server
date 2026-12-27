import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/redis/client.js", () => ({ initRedis: async () => ({ get: async () => null, set: async () => undefined }) }));
vi.mock("../src/lib/logger.js", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));

const { prefersAsync } = await import("../src/lib/blossom/deferred.js");

describe("Prefer: respond-async", () => {
	it("is found among other preferences", () => {
		for (const value of ["respond-async", "Respond-Async", "return=minimal, respond-async", "respond-async; wait=10", ["wait=5", "respond-async"]]) expect(prefersAsync(value)).toBe(true);
	});
	it("is not taken from anything else", () => {
		for (const value of [undefined, "", "wait=10", "no-respond-async", "respond-asynchronously"]) expect(prefersAsync(value)).toBe(false);
	});
});
