import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/logger.js", () => ({ logger: { warn: vi.fn() } }));

import { lastKnown } from "../src/lib/lastknown.js";

const after = <T>(ms: number, value: T) => () => new Promise<T>(resolve => setTimeout(() => resolve(value), ms));

describe("last known figure", () => {
	it("waits the first time, and afterwards only a little", async () => {
		expect(await lastKnown("a", after(60, 1), 10)).toBe(1);
		expect(await lastKnown("a", after(60, 2), 10)).toBe(1);
		await after(80, null)();
		expect(await lastKnown("a", after(0, 3), 50)).toBe(3);
	});

	it("reads once however many ask", async () => {
		const read = vi.fn(after(30, 5));
		expect(await Promise.all([lastKnown("b", read), lastKnown("b", read)])).toEqual([5, 5]);
		expect(read).toHaveBeenCalledTimes(1);
	});

	it("shows the last one when the reading fails", async () => {
		await expect(lastKnown("c", () => Promise.reject(new Error("down")))).rejects.toThrow("down");
		await lastKnown("c", after(0, 7));
		expect(await lastKnown("c", () => Promise.reject(new Error("down")))).toBe(7);
	});
});
