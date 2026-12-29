import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ rows: [] as any[], banned: [] as string[] }));
vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../src/lib/security/banned.js", () => ({ isEntityBanned: async (id: string) => state.banned.includes(id) }));
vi.mock("../src/lib/database/core.js", () => ({
	dbMultiSelect: async (_fields: string[], _table: string, where: string, values: any[]) => state.rows.filter(row => where.startsWith("id IN") ? values.includes(row.id)
		: (values.includes(row.original_hash) || values.includes(row.hash)) && where.includes(`active = '${row.active}'`) && !where.includes(`'${row.status}'`)),
	dbUpdateByIds: async (_table: string, fields: any, ids: number[]) => { state.rows.filter(row => ids.includes(row.id)).forEach(row => Object.assign(row, fields)); return ids; },
}));

import { followCopies } from "../src/lib/moderation/copies.js";

const [A, B, C] = ["a", "b", "c"].map(letter => letter.repeat(64));
const active = (): number[] => state.rows.map(row => row.active);

describe("a file hidden or shown by a moderator", () => {

	beforeEach(() => {
		state.banned = [];
		const row = { active: 1, status: "success", hash: B, original_hash: A };
		state.rows = [{ ...row, id: 1, pubkey: "one" }, { ...row, id: 2, pubkey: "two" }, { ...row, id: 3, pubkey: "three", original_hash: B }, { ...row, id: 4, pubkey: "four", hash: C, original_hash: C }];
	});

	it("takes the same one of other people, and nothing else", async () => {
		state.rows[0].active = 0;
		expect((await followCopies([1], false)).map(copy => copy.id)).toEqual([2, 3]);
		expect(active()).toEqual([0, 0, 0, 1]);
	});

	it("comes back for all but the banned and the failed", async () => {
		state.rows.forEach(row => { row.active = 0; });
		state.rows[0].active = 1; state.rows[2].status = "failed"; state.banned = ["two"];
		expect(await followCopies([1], true)).toEqual([]);
		state.banned = [];
		expect((await followCopies([1], true)).map(copy => copy.id)).toEqual([2]);
		expect(active()).toEqual([1, 1, 0, 0]);
	});
});
