import { beforeEach, describe, expect, it, vi } from "vitest";

const key = "11".repeat(32), ada = "a".repeat(64), bob = "b".repeat(64);
const db = vi.hoisted(() => ({ registered: [] as string[], allowed: [] as string[], reads: 0 }));

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../src/lib/config/core.js", () => ({ getConfig: (domain: string) => domain == "nokey.test" ? "" : key }));
vi.mock("../src/lib/accounts.js", () => ({ PENDING_ROW: "0", hasAccount: vi.fn() }));
vi.mock("../src/lib/relay/bans.js", () => ({ isRelayPubkeyBanned: () => false }));
vi.mock("../src/lib/database/core.js", () => ({
	connect: vi.fn(), dbInsert: vi.fn(async () => 1), dbUpdate: vi.fn(async () => true),
	dbMultiSelect: vi.fn(async (fields: string[], table: string, where: string) => {
		if (fields[0] == "id") return [{ id: 1 }];
		if (where == "relaymember = 1") return db.allowed.map(hex => ({ hex }));
		db.reads++;
		return db.registered.map(hex => ({ hex }));
	}),
}));

import { verifyEvent } from "nostr-tools";
import { getMembershipList } from "../src/lib/nostr/NIP43.js";
import { setRelayMember } from "../src/lib/relay/members.js";

describe("the signed list of members", () => {
	beforeEach(() => { db.registered = [ada, "not a key"]; db.allowed = []; db.reads = 0; });

	it("needs the key of the domain", async () => {
		expect(await getMembershipList("nokey.test")).toBeNull();
	});

	it("is kept until the members change", async () => {
		const first = await getMembershipList("nc.test");
		expect(first && verifyEvent(first)).toBe(true);
		expect(first?.tags).toEqual([["-"], ["member", ada]]);
		await getMembershipList("nc.test");
		expect(db.reads).toBe(1);

		db.allowed = [bob];
		await setRelayMember(bob, true, "test");
		expect((await getMembershipList("nc.test"))?.tags).toEqual([["-"], ["member", ada], ["member", bob]]);
		expect(db.reads).toBe(2);
	});
});
