import { describe, expect, it, vi } from "vitest";

const settings: { [key: string]: unknown } = {};
vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../src/lib/config/core.js", () => ({
	getConfig: (domain: string, path: string[]) => settings[`${domain}:${path.join(".")}`],
	isModuleEnabled: () => true,
}));
const made: unknown[][] = [];
let count = 0;
vi.mock("../src/lib/database/core.js", () => ({
	dbInsert: vi.fn(async () => 1),
	dbMultiSelect: vi.fn(async () => []),
	dbTransaction: async (_name: string, work: (conn: object) => Promise<unknown>) => work({
		execute: async (sql: string, params: unknown[]) => {
			if (sql.startsWith("INSERT")) made.push(params);
			return [[{ n: count }]];
		},
	}),
}));

import { dbMultiSelect } from "../src/lib/database/core.js";
import { addInvites, suggestPeople, createInvite, generateInviteCode, invitesPerUser } from "../src/lib/invitations.js";

describe("invites", () => {

	settings["club.test:register.requireinvite"] = true;
	settings["club.test:register.invitesPerUser"] = 3;
	settings["open.test:register.requireinvite"] = false;
	settings["open.test:register.invitesPerUser"] = 3;
	const address = { id: 7, username: "ana", domain: "club.test", active: true };

	it("are for the domains that ask for one", () => {
		expect(invitesPerUser("club.test")).toBe(3);
		expect(invitesPerUser("open.test")).toBe(0);
	});

	it("have codes that are easy to type and hard to guess", () => {
		const codes = new Set(Array.from({ length: 500 }, generateInviteCode));
		expect(codes.size).toBe(500);
		for (const code of codes) expect(code).toMatch(/^[a-hjkmnp-z2-9]{12}$/);
	});

	it("run out, and are tied to the domain of whoever makes them", async () => {
		const first = await createInvite(address);
		expect(first).toEqual({ code: made[0][0] });
		expect(made[0].slice(1, 3)).toEqual([7, "club.test"]);
		count = 3;
		expect(await createInvite(address)).toBe("none");
		count = 0;
		expect(await createInvite({ ...address, active: false })).toBe("none");
		expect(await createInvite({ ...address, domain: "open.test" })).toBe("none");
	});

	it("say what is wrong when an admin adds them", async () => {
		expect(await addInvites({ count: 0 }, "a")).toBe("Between 1 and 100 at a time");
		expect(await addInvites({ count: "500" }, "a")).toBe("Between 1 and 100 at a time");
		expect(await addInvites({ domain: "other.test" }, "a")).toBe("other.test is not a domain of this server");
		expect(await addInvites({ origin: "nobody@club.test" }, "a")).toBe("Nobody here is called nobody@club.test");
	});

	it("ask for the domain when a name is on several", async () => {
		vi.mocked(dbMultiSelect).mockResolvedValueOnce([{ id: 1, domain: "a.test" }, { id: 2, domain: "b.test" }]);
		expect(await addInvites({ origin: "ana" }, "a")).toBe("ana exists on several domains. Write it whole, like ana@a.test");
	});

	it("suggest names as they are typed", async () => {
		vi.mocked(dbMultiSelect).mockResolvedValueOnce([{ username: "ana", domain: "a.test" }]);
		expect(await suggestPeople(" an_ ")).toEqual(["ana@a.test"]);
		expect(vi.mocked(dbMultiSelect).mock.lastCall?.[3]).toEqual(["%an\\_%", "an\\_%"]);
		await suggestPeople("ana@a.t");
		expect(vi.mocked(dbMultiSelect).mock.lastCall?.[3]).toEqual(["ana", "a.t%", "ana%"]);
		vi.mocked(dbMultiSelect).mockClear();
		expect(await suggestPeople("  ")).toEqual([]);
		expect(dbMultiSelect).not.toHaveBeenCalled();
	});
});
