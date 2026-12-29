import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ up: true, pools: 0 }));
vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() } }));
vi.mock("../src/lib/config/core.js", () => ({ getConfig: () => "" }));
vi.mock("mysql2/promise", () => ({
	createPool: () => {
		db.pools++;
		return { getConnection: async () => { if (!db.up) throw new Error("connect ECONNREFUSED"); return { release: () => undefined }; }, end: async () => undefined };
	},
}));

describe("when the database goes away", () => {
	const exit = vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
	beforeEach(() => { vi.resetModules(); vi.useFakeTimers(); db.up = true; db.pools = 0; exit.mockClear(); });
	afterEach(() => { vi.useRealTimers(); });

	it("everybody waits for the same new pool", async () => {
		const { connect } = await import("../src/lib/database/core.js");
		const first = await connect("test");
		await vi.advanceTimersByTimeAsync(1500);
		db.up = false;
		const waiting = Promise.all(Array.from({ length: 20 }, () => connect("test")));
		await vi.advanceTimersByTimeAsync(15000);
		expect(exit).not.toHaveBeenCalled();
		expect(db.pools).toBeLessThan(12);
		db.up = true;
		await vi.advanceTimersByTimeAsync(2000);
		const pools = new Set(await waiting);
		expect(pools.size).toBe(1);
		expect(pools.has(first)).toBe(false);
	});

	it("stops after a minute", async () => {
		db.up = false;
		const { connect } = await import("../src/lib/database/core.js");
		const failed = connect("test").catch(error => String(error));
		await vi.advanceTimersByTimeAsync(58000);
		expect(exit).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(4000);
		expect(await failed).toContain("exit");
		expect(exit).toHaveBeenCalledWith(1);
	});
});
