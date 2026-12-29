import { getPublicKey } from "nostr-tools/pure";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPaymentsDb, hasSqlite } from "./payments-helpers.js";

const state = vi.hoisted(() => ({ db: null as any, release: "gone" as string, generated: 0, stored: [] as string[] }));

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../src/lib/authorization.js", () => ({ generatePassword: async () => { state.generated++; return "x"; } }));
vi.mock("../src/lib/payments/core.js", () => ({ releaseTransaction: async () => state.release, leaveTransaction: async () => state.release != "paid", calculateSatoshi: () => 100 }));
vi.mock("../src/lib/config/core.js", () => ({ getConfig: () => 100, isModuleEnabled: (_name: string, domain: string) => domain == "paid.test" }));
vi.mock("../src/lib/database/core.js", () => ({
	dbMultiSelect: async (fields: string[], from: string, where: string, params: any[], first = true) => {
		const rows = (await state.db.execute(`SELECT ${fields.join(",")} FROM ${from} WHERE ${where}`, params))[0];
		return first ? rows.slice(0, 1) : rows;
	},
	dbUpdate: async (table: string, fields: any, where: string[], values: any[]) =>
		(await state.db.execute(`UPDATE ${table} SET ${Object.keys(fields).map(key => `${key} = ?`).join(", ")} WHERE ${where.map(key => `${key} = ?`).join(" AND ")}`, [...Object.values(fields), ...values]))[0].affectedRows > 0,
	dbDelete: async (table: string, where: string[], values: any[]) =>
		(await state.db.execute(`DELETE FROM ${table} WHERE ${where.map(key => `${key} = ?`).join(" AND ")}`, values))[0].affectedRows > 0,
	dbUpsert: async (table: string, row: any) => {
		const { pubkey: _pubkey, password, allowed: _allowed, ...rest } = row;
		state.stored.push(password);
		await new Promise(resolve => setTimeout(resolve, 5));
		return (await state.db.execute(`INSERT INTO ${table} (${Object.keys(rest).join(", ")}) VALUES (${Object.keys(rest).map(() => "?").join(", ")})`, Object.values(rest)))[0].insertId;
	},
}));

import { addNewUsername, cleanPendingUsers, confirmRegistration, getUnpaidRegistration, isAlreadyTheirs, isUsernameAvailable, leaveUnpaidName } from "../src/lib/register.js";

const add = (row: any): void => {
	const all = { hex: "a", username: "bob", domain: "paid.test", active: 0, pendingotc: 0, comments: "", transactionid: null, balance: 0, date: new Date(), ...row };
	state.db.run(`INSERT INTO registered (${Object.keys(all).join(", ")}) VALUES (${Object.keys(all).map(() => "?").join(", ")})`, ...Object.values(all));
};
const invoice = (id: number, paid: number): void => state.db.run("INSERT INTO transactions (id, accountid, satoshi, paid) VALUES (?, 1, 100, ?)", id, paid);
const user = (id: number): any => state.db.all("SELECT * FROM registered WHERE id = ?", id)[0];
const ago = (minutes: number): Date => new Date(Date.now() - minutes * 60000);

describe.skipIf(!hasSqlite)("registration states", () => {

	beforeEach(() => { state.db = createPaymentsDb(); state.release = "gone"; state.generated = 0; state.stored = []; });

	it("the code alone doesn't activate an address that costs money", async () => {
		invoice(5, 0);
		add({ id: 1, pendingotc: 1, transactionid: 5 });
		expect(await confirmRegistration("a", "paid.test")).toBe("payment");
		expect(user(1)).toMatchObject({ active: 0, pendingotc: 0, comments: "Pending payment" });
		expect(await getUnpaidRegistration("a", "paid.test", "bob")).toMatchObject({ id: 1, transactionid: 5 });
	});

	it("another name can be asked for before paying, and the first is free at once", async () => {
		invoice(5, 0);
		add({ id: 1, transactionid: 5, comments: "Pending payment" });
		expect(await isUsernameAvailable("bob", "paid.test", "b")).toBe(false);
		expect(await leaveUnpaidName((await getUnpaidRegistration("a", "paid.test"))!)).toBe(true);
		expect(await isUsernameAvailable("bob", "paid.test", "b")).toBe(true);
		expect(user(1)).toMatchObject({ active: 0, pendingotc: 1, transactionid: null });
	});

	it("not one that was paid meanwhile", async () => {
		invoice(5, 0);
		add({ id: 1, transactionid: 5, comments: "Pending payment" });
		state.release = "paid";
		expect(await leaveUnpaidName((await getUnpaidRegistration("a", "paid.test"))!)).toBe(false);
		expect(user(1)).toMatchObject({ pendingotc: 0, transactionid: 5 });
	});

	it("nor before its invoice exists", async () => {
		add({ id: 1, pendingotc: 1 });
		expect(await confirmRegistration("a", "paid.test")).toBe("payment");
	});

	it("activates a paid one, and a free one", async () => {
		invoice(5, 1);
		add({ id: 1, pendingotc: 1, transactionid: 5 });
		add({ id: 2, pendingotc: 1, domain: "free.test" });
		expect(await confirmRegistration("a", "paid.test")).toBe("active");
		expect(await confirmRegistration("a", "free.test")).toBe("active");
		expect([user(1).active, user(2).active]).toEqual([1, 1]);
	});

	it("doesn't bring back an account an admin switched off", async () => {
		add({ id: 1, comments: "spam" });
		expect(await confirmRegistration("a", "paid.test")).toBe("none");
		expect(user(1).active).toBe(0);
	});

	it("without a password none is made up, stored or sent", async () => {
		const key = getPublicKey(new Uint8Array(32).fill(9));
		expect(await addNewUsername("eva", key, "", "free.test", "", true, "", false)).toBeGreaterThan(0);
		expect([state.generated, ...state.stored]).toEqual([0, ""]);
		expect(await addNewUsername("eve", getPublicKey(new Uint8Array(32).fill(8)), "a long password", "free.test", "", true, "", false)).toBeGreaterThan(0);
		expect(state.stored[1].length).toBeGreaterThan(20);
	});

	it("a code confirms the name it was asked for, not one written over it", async () => {
		add({ id: 1, pendingotc: 1, username: "other", domain: "free.test" });
		expect(await confirmRegistration("a", "free.test", "bob")).toBe("changed");
		expect(user(1)).toMatchObject({ active: 0, pendingotc: 1 });
		expect(await confirmRegistration("a", "free.test", "Other")).toBe("active");
	});

	it("knows a registration asked for again", async () => {
		add({ id: 1, active: 1 });
		add({ id: 2, hex: "b", username: "eva", comments: "Pending payment" });
		add({ id: 3, hex: "c", username: "ana", pendingotc: 1 });
		add({ id: 4, hex: "d", username: "off", comments: "spam" });
		expect(await isAlreadyTheirs("a", "paid.test", "bob", true)).toBe(true);
		expect(await isAlreadyTheirs("b", "paid.test", "bob")).toBe(false);
		expect([await isAlreadyTheirs("b", "paid.test", "eva"), await isAlreadyTheirs("b", "paid.test", "eva", true)]).toEqual([true, false]);
		expect([await isAlreadyTheirs("c", "paid.test", "ana"), await isAlreadyTheirs("d", "paid.test", "off")]).toEqual([false, false]);
	});

	it("one key asking for two names at once gets one", async () => {
		const key = getPublicKey(new Uint8Array(32).fill(5));
		const ids = await Promise.all(["one", "two"].map(name => addNewUsername(name, key, "", "free.test", "", true, "", false)));
		expect(ids.filter(id => id > 0).length).toBe(1);
	});

	it("gives a name to one key only", async () => {
		add({ id: 1, hex: "a", pendingotc: 1, domain: "free.test" });
		add({ id: 2, hex: "b", pendingotc: 1, domain: "free.test" });
		expect(await confirmRegistration("b", "free.test")).toBe("active");
		expect(await confirmRegistration("a", "free.test")).toBe("taken");
	});

	it("gives it to one of two that ask at once", async () => {
		const keys = [1, 2].map(n => getPublicKey(new Uint8Array(32).fill(n)));
		const ids = await Promise.all(keys.map(key => addNewUsername("ana", key, "password", "free.test", "", true, "", false)));
		expect(ids.filter(id => id > 0).length).toBe(1);
	});

	it("a paid name is taken, one that only waits for its code isn't", async () => {
		invoice(5, 1);
		add({ id: 1, pendingotc: 1, username: "paid", transactionid: 5 });
		add({ id: 2, pendingotc: 1, username: "waiting" });
		expect(await isUsernameAvailable("paid", "paid.test")).toBe(false);
		expect(await isUsernameAvailable("paid", "paid.test", "a")).toBe(true);
		expect(await isUsernameAvailable("waiting", "paid.test")).toBe(true);
	});

	it("cleans what nobody finished, not what is recent or anything else", async () => {
		add({ id: 1, pendingotc: 1, date: ago(70) });
		add({ id: 2, pendingotc: 1, date: ago(20) });
		add({ id: 3, comments: "Pending payment", date: ago(25 * 60) });
		add({ id: 4, comments: "Pending payment", date: ago(60) });
		add({ id: 5, comments: "spam", date: ago(99999) });
		add({ id: 6, pendingotc: 1, active: 1, date: ago(20) });
		state.db.run("INSERT INTO invitations (id, code, inviteeid) VALUES (1, 'x', 1)");
		await cleanPendingUsers();
		expect(state.db.all("SELECT id FROM registered ORDER BY id").map((row: any) => row.id)).toEqual([2, 4, 5, 6]);
		expect(user(6).pendingotc).toBe(0);
		expect(state.db.all("SELECT inviteeid FROM invitations")[0].inviteeid).toBeNull();
	});

	it("keeps one whose invoice is paid or can still be", async () => {
		add({ id: 1, pendingotc: 1, date: ago(70), transactionid: 5 });
		for (const release of ["paid", "pending"]) {
			state.release = release;
			await cleanPendingUsers();
			expect(user(1)).toBeTruthy();
		}
	});
});
