import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPaymentsDb, hasSqlite } from "./payments-helpers.js";

// checkTransaction over a real SQL engine, with a wallet that says what each test needs.
const state = vi.hoisted(() => ({ db: null as any, wallet: "unpaid" as string, issued: 0, preimage: "" }));

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../src/lib/nostr/NIP04.js", () => ({ sendMessage: vi.fn(async () => true) }));
vi.mock("../src/lib/nostr/NIP47.js", () => ({ generateNwcInvoice: vi.fn(), isInvoicePaidNwc: vi.fn() }));
vi.mock("../src/lib/config/core.js", () => ({
	getConfig: (_tenant: string | null, path: string[]) => ({ LNAddress: "me@wallet.test", paymentProvider: "lnbits", invoicePaidInterval: 100000 } as any)[path[1]],
	getTenants: () => [],
	// Off for the pollers, which start with the module.
	isModuleEnabled: (_name: string, tenant: string) => tenant == "site.test",
}));
vi.mock("../src/lib/payments/lnbits.js", () => ({
	generateLNBitsInvoice: vi.fn(async (amount: number) => {
		state.issued++;
		return { paymentRequest: "lnbc" + state.issued, paymentHash: "hash" + state.issued, satoshi: amount, isPaid: false, preimage: "", createdDate: new Date(), expiryDate: new Date(Date.now() + 3600000), paidDate: null, description: "", transactionid: 0, accountid: 0 };
	}),
	isInvoicePaidLNbits: vi.fn(async () => ({ status: state.wallet, paiddate: "", preimage: state.preimage })),
}));
vi.mock("../src/lib/database/core.js", () => ({
	dbTransaction: (_source: string, work: any) => state.db.transaction(work),
	dbSelect: async (sql: string, field: string, params: any[]) => (await state.db.execute(sql, params))[0][0]?.[field] ?? "",
	dbMultiSelect: async (fields: string[], from: string, where: string, params: any[], first = true) => {
		const rows = (await state.db.execute(`SELECT ${fields.join(",")} FROM ${from} WHERE ${where}`, params))[0];
		return first ? rows.slice(0, 1) : rows;
	},
	dbUpdate: async (table: string, fields: any, where: string[], values: any[]) =>
		(await state.db.execute(`UPDATE ${table} SET ${Object.keys(fields).map(key => `${key} = ?`).join(", ")} WHERE ${where.map(key => `${key} = ?`).join(" AND ")}`, [...Object.values(fields), ...values]))[0].affectedRows > 0,
	dbUpdateByIds: async (table: string, fields: any, ids: number[]) => { for (const id of ids) await state.db.execute(`UPDATE ${table} SET transactionid = NULL WHERE id = ?`, [id]); return ids; },
}));

import { addBalance, checkTransaction, collectInvoice, getInvoice, releaseTransaction } from "../src/lib/payments/core.js";
import { emptyTransaction } from "../src/interfaces/payments.js";

const USER = 1100000001;
// 100 sats: at the maximum size.
const check = (transactionid = "", file = "1") => checkTransaction("site.test", transactionid, file, "mediafiles", 1000, 0, 1000, 100, "a");
const expire = (id: number) => state.db.run("UPDATE transactions SET expirydate = ? WHERE id = ?", new Date(Date.now() - 3600000), id);

describe.skipIf(!hasSqlite)("checkTransaction", () => {

	beforeEach(() => {
		state.db = createPaymentsDb();
		state.db.run("INSERT INTO registered (id, hex, active) VALUES (1, 'a', 1)");
		state.db.run("INSERT INTO mediafiles (id, pubkey) VALUES (1, 'a')");
		state.wallet = "unpaid";
		state.issued = 0;
	});

	it("keeps the same invoice while it can be paid", async () => {
		const first = await check();
		expect(first).toMatchObject({ isPaid: false, satoshi: 100, paymentRequest: "lnbc1" });
		expect(await check(String(first.transactionid))).toMatchObject({ transactionid: first.transactionid, paymentRequest: "lnbc1" });
		// Even when the caller doesn't know it.
		expect((await check()).transactionid).toBe(first.transactionid);
		expect(state.issued).toBe(1);
	});

	it("settles an expired invoice that was paid instead of replacing it", async () => {
		const { transactionid } = await check();
		expire(transactionid);
		state.wallet = "paid";
		expect(await check(String(transactionid))).toMatchObject({ transactionid, isPaid: true, paymentHash: "hash1" });
		expect(state.issued).toBe(1);
	});

	it("leaves an expired invoice alone when the wallet doesn't answer", async () => {
		const { transactionid } = await check();
		expire(transactionid);
		state.wallet = "unknown";
		expect(await check(String(transactionid))).toMatchObject({ transactionid, isPaid: false, paymentHash: "hash1" });
		expect(state.issued).toBe(1);
	});

	it("renews an expired invoice nobody paid", async () => {
		const { transactionid } = await check();
		expire(transactionid);
		expect(await check(String(transactionid))).toMatchObject({ transactionid, isPaid: false, paymentHash: "hash2" });
	});

	it("never renews a paid one, however old", async () => {
		const { transactionid } = await check();
		await collectInvoice("site.test", await getInvoice("site.test", "hash1"));
		expire(transactionid);
		expect(await check(String(transactionid))).toMatchObject({ isPaid: true, paymentHash: "hash1" });
		expect(state.issued).toBe(1);
	});

	it("pays from the balance with the price and no more", async () => {
		await addBalance("site.test", USER, 99);
		const { transactionid, isPaid } = await check();
		expect(isPaid).toBe(false);
		await addBalance("site.test", USER, 1);
		expect((await check(String(transactionid))).isPaid).toBe(true);
	});

	it("collects the Lightning payment before touching the balance", async () => {
		const { transactionid } = await check();
		await addBalance("site.test", USER, 500);
		state.wallet = "paid";
		expect((await check(String(transactionid))).isPaid).toBe(true);
		expect(state.db.all("SELECT SUM(credit) - SUM(debit) AS balance FROM ledger WHERE accountid = ?", USER)[0].balance).toBe(500);
	});

	it("doesn't write on the shared empty transaction", async () => {
		await check();
		expect(emptyTransaction.satoshi).toBe(0);
		expect(await checkTransaction("other.test", "", "1", "mediafiles", 1000, 0, 1000, 100, "a")).toEqual(emptyTransaction);
	});

	it("releases an invoice only when it is certain nobody paid it", async () => {
		const { transactionid } = await check();
		expect(await releaseTransaction(transactionid)).toBe("pending");
		expire(transactionid);
		state.wallet = "unknown";
		expect(await releaseTransaction(transactionid)).toBe("pending");
		state.wallet = "unpaid";
		expect(await releaseTransaction(transactionid)).toBe("gone");
		expect(state.db.all("SELECT id FROM transactions")).toHaveLength(0);
		expect(state.db.all("SELECT transactionid FROM mediafiles")[0].transactionid).toBeNull();
	});
});
