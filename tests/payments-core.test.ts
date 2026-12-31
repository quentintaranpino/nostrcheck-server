import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPaymentsDb, hasSqlite } from "./payments-helpers.js";

// checkTransaction over a real SQL engine, with a wallet that says what each test needs.
const state = vi.hoisted(() => ({ db: null as any, wallet: "unpaid" as string, issued: 0, preimage: "", takes: 0, asked: 0, max: 5000, min: 1 }));

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../src/lib/visits.js", () => ({ noteSale: vi.fn() }));
vi.mock("../src/lib/nostr/NIP04.js", () => ({ sendMessage: vi.fn(async () => true) }));
vi.mock("../src/lib/nostr/NIP47.js", () => ({ generateNwcInvoice: vi.fn(), isInvoicePaidNwc: vi.fn() }));
vi.mock("../src/lib/config/core.js", () => ({
	getConfig: (_tenant: string | null, path: string[]) => path[2] == "balanceMaxSatoshi" ? state.max : path[2] == "registerMinSatoshi" ? state.min : ({ LNAddress: "me@wallet.test", paymentProvider: "lnbits", invoicePaidInterval: 100000 } as any)[path[1]],
	getTenants: () => [],
	// Off for the pollers, which start with the module.
	isModuleEnabled: (_name: string, tenant: string) => tenant == "site.test",
}));
vi.mock("../src/lib/payments/lnbits.js", () => ({
	generateLNBitsInvoice: vi.fn(async (amount: number) => {
		state.asked++;
		if (state.takes) vi.advanceTimersByTime(state.takes);
		if (state.wallet == "down") return { paymentRequest: "", paymentHash: "" };
		state.issued++;
		return { paymentRequest: "lnbc" + state.issued, paymentHash: "hash" + state.issued, satoshi: amount, isPaid: false, preimage: "", createdDate: new Date(), expiryDate: new Date(Date.now() + 3600000), paidDate: null, description: "", transactionid: 0, accountid: 0 };
	}),
	isInvoicePaidLNbits: vi.fn(async () => {
		state.asked++;
		if (state.takes) vi.advanceTimersByTime(state.takes);
		return { status: state.wallet == "down" ? "unknown" : state.wallet, paiddate: "", preimage: state.preimage };
	}),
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

import { addBalance, calculateSatoshi, checkTransaction, claimPaidQuote, claimTransaction, collectInvoice, getInvoice, getSpendableBalance, getUnpaidInvoices, getUnpaidTransactionsBalance, leaveTransaction, payFromBalance, priceUpload, quoteTransaction, releaseTransaction, returnToQuote } from "../src/lib/payments/core.js";
import { logger, logMeasure } from "../src/lib/logger.js";
import { createDeposit } from "../src/lib/payments/deposit.js";
import { generateLNBitsInvoice } from "../src/lib/payments/lnbits.js";
import { noteSale } from "../src/lib/visits.js";
import { emptyInvoice, emptyTransaction } from "../src/interfaces/payments.js";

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

	it("says in the wallet which name is paid, and counts its invoice and its payment once", async () => {
		state.db.run("INSERT INTO registered (id, hex, username, domain, active, comments) VALUES (2, 'b', 'marina', 'site.test', 0, 'Pending payment')");
		const pay = (id = "") => checkTransaction("site.test", id, "2", "registered", 6, 3, 20, 2000, "b");
		const first = await pay();
		expect(vi.mocked(generateLNBitsInvoice).mock.lastCall?.[1]).toBe("marina@site.test, paid once");
		await pay(String(first.transactionid));
		state.wallet = "paid";
		expire(first.transactionid);
		expect((await pay(String(first.transactionid))).isPaid).toBe(true);
		await pay(String(first.transactionid));
		expect(vi.mocked(noteSale).mock.calls).toEqual([["invoice", "site.test"], ["paid", "site.test"]]);
	});

	it("keeps the same invoice while it can be paid", async () => {
		const first = await check();
		expect(first).toMatchObject({ isPaid: false, satoshi: 100, paymentRequest: "lnbc1" });
		expect(await check(String(first.transactionid))).toMatchObject({ transactionid: first.transactionid, paymentRequest: "lnbc1" });
		// Even when the caller doesn't know it.
		expect((await check()).transactionid).toBe(first.transactionid);
		expect(state.issued).toBe(1);
	});

	it("writes who asked for an invoice, made or not", async () => {
		state.wallet = "down";
		await check();
		expect(logger.warn).toHaveBeenCalledWith("requestInvoice - No invoice of 100 sats for mediafiles:1 account: 1100000001 | a");
		state.wallet = "unpaid";
		await check();
		expect(logMeasure).toHaveBeenLastCalledWith("requestInvoice - Invoice of 100 sats for mediafiles:1 account: 1100000001 | a");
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

	it("one left for another name and paid by mistake goes to the balance", async () => {
		const { transactionid } = await check();
		state.wallet = "unpaid";
		expect(await leaveTransaction(transactionid)).toBe(true);
		expect(state.db.all("SELECT type, paid FROM transactions")).toEqual([{ type: "deposit", paid: 0 }]);
		expect(state.db.all("SELECT id FROM ledger WHERE transactionid = ?", transactionid)).toHaveLength(0);
		state.wallet = "paid";
		await collectInvoice("site.test", { ...emptyInvoice, transactionid });
		expect(await getSpendableBalance("site.test", USER)).toBe(100);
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

// What HEAD /upload promises and PUT collects.
describe.skipIf(!hasSqlite)("quotes", () => {

	const quote = (reference = "Quote for: x", size = 1000) => quoteTransaction("site.test", "", reference, "mediafiles", size, 1000, 100, "a");
	const claim = (hash: string, reference = "Quote for: x", file = "1", size = 1000) => claimTransaction(hash, reference, "mediafiles", file, size, 1000, 100);
	const invoiceOf = (file: number) => state.db.all("SELECT transactionid FROM mediafiles WHERE id = ?", file)[0].transactionid;

	beforeEach(() => {
		state.db = createPaymentsDb();
		state.db.run("INSERT INTO registered (id, hex, active) VALUES (1, 'a', 1), (2, 'a', 1)");
		state.db.run("INSERT INTO mediafiles (id, pubkey) VALUES (1, 'a'), (2, 'a')");
		Object.assign(state, { wallet: "unpaid", issued: 0, takes: 0, asked: 0 });
	});

	it("gives the same invoice for the same file, and another for another", async () => {
		const first = await quote();
		expect((await quote()).transactionid).toBe(first.transactionid);
		expect((await quote("Quote for: y")).transactionid).not.toBe(first.transactionid);
		expect(state.issued).toBe(2);
	});

	it("never takes the balance, the upload does and once", async () => {
		await addBalance("site.test", USER, 150);
		for (let i = 0; i < 3; i++) expect((await quote()).isPaid).toBe(true);
		expect(await getSpendableBalance("site.test", USER)).toBe(150);
		expect((await check()).isPaid).toBe(true);
		expect(await getSpendableBalance("site.test", USER)).toBe(50);
	});

	it("one payment is for one file, the one it was asked for", async () => {
		await quote();
		expect(await claim("hash1", "Quote for: y", "2")).toBe(0);
		expect(await claim("unknown")).toBe(0);
		expect(await claim("hash1")).toBeGreaterThan(0);
		expect(await claim("hash1", "Quote for: x", "2")).toBe(0);
		expect(invoiceOf(1)).toBeGreaterThan(0);
		expect(invoiceOf(2)).toBeNull();
	});

	it("two uploads at once with the same payment: one gets it", async () => {
		await quote();
		const results = await Promise.all([claim("hash1", "Quote for: x", "1"), claim("hash1", "Quote for: x", "2")]);
		expect(results.filter(id => id > 0)).toHaveLength(1);
	});

	it("a payment whose proof got lost is found, once, and goes back when nothing was stored", async () => {
		const claimPaid = (file: string, reference = "Quote for: x") => claimPaidQuote(reference, "mediafiles", file, 1000, 1000, 100);
		const { transactionid } = await quote();
		expect(await claimPaid("1")).toBe(0);
		state.db.run("UPDATE transactions SET paid = 1 WHERE id = ?", transactionid);
		expect(await claimPaid("1", "Quote for: y")).toBe(0);
		expect(await claimPaid("1")).toBe(transactionid);
		expect(await claimPaid("2")).toBe(0);
		expect(await returnToQuote(transactionid, "Quote for: x")).toBe(true);
		expect(await claimPaid("2")).toBe(transactionid);
	});

	it("refuses the invoice of a smaller file", async () => {
		await quote("Quote for: x", 500);
		expect(await claim("hash1")).toBe(0);
		expect(await claim("hash1", "Quote for: x", "1", 500)).toBeGreaterThan(0);
	});

	it("an ordinary invoice can't be moved to another file", async () => {
		await check();
		expect(await claim("hash1", "Quote for: x", "2")).toBe(0);
	});

	it("lists what is unpaid without asking the wallet", async () => {
		const { transactionid } = await check();
		state.asked = 0;
		expect((await getUnpaidInvoices("site.test", [transactionid, null, "0"])).get(transactionid)).toEqual({ paymentRequest: "lnbc1", expired: false });
		expire(transactionid);
		expect((await getUnpaidInvoices("site.test", [transactionid])).get(transactionid)?.expired).toBe(true);
		await collectInvoice("site.test", await getInvoice("site.test", "hash1"));
		expect((await getUnpaidInvoices("site.test", [transactionid])).size).toBe(0);
		expect(state.asked).toBe(0);
	});

	it("pays from several accounts, or from none when something fails", async () => {
		await addBalance("site.test", USER, 60);
		await addBalance("site.test", USER + 1, 60);
		const pay = (amount: number, deliver = async () => { /* bought */ }) => payFromBalance("site.test", [USER, USER + 1], amount, "Storage", deliver);
		const left = async () => [await getSpendableBalance("site.test", USER), await getSpendableBalance("site.test", USER + 1)];
		expect(await pay(121)).toBe(false);
		expect(await pay(100, async () => { throw new Error("not saved"); })).toBe(false);
		expect(await left()).toEqual([60, 60]);
		expect(await pay(100)).toBe(true);
		expect(await left()).toEqual([0, 20]);
	});
});

describe.skipIf(!hasSqlite)("deposits", () => {

	const deposit = (amount: number, cover = false, key = "a") => createDeposit("site.test", key, amount, cover);
	const arrive = async (hash: string) => await collectInvoice("site.test", await getInvoice("site.test", hash));
	const balance = () => getSpendableBalance("site.test", USER);
	const revenue = () => Number(state.db.all("SELECT COALESCE(SUM(credit) - SUM(debit), 0) AS n FROM ledger WHERE accountid = 4000")[0].n);

	beforeEach(() => {
		state.db = createPaymentsDb();
		state.db.run("INSERT INTO registered (id, hex, active) VALUES (1, 'a', 1), (2, 'a', 1), (3, 'b', 0)");
		for (let i = 1; i <= 15; i++) state.db.run("INSERT INTO mediafiles (id, pubkey) VALUES (?, 'a')", i);
		Object.assign(state, { wallet: "unpaid", issued: 0, takes: 0, asked: 0, max: 5000 });
	});

	it("takes no more than it says, one after another or at once", async () => {
		const amounts = [4999, 4998, 4997, 4996, 4995, 4994];
		const answers = await Promise.all(amounts.map(amount => deposit(amount)));
		// Twice the most, for who changes the amount.
		expect(answers.filter(answer => answer.code == 200).length).toBe(2);
		expect((await deposit(4000)).code).toBe(429);
		// The same amount is the same invoice.
		expect((await deposit(4999)).paymentRequest).toBe(answers[0].paymentRequest);
	});

	it("an admin takes out what there is, never more, and only from who exists", async () => {
		expect(await addBalance("site.test", USER, 300)).toBe(true);
		expect(await addBalance("site.test", USER, -301)).toBe(false);
		expect(await addBalance("site.test", USER, 1.5)).toBe(false);
		expect(await addBalance("site.test", 1100000099, 100)).toBe(false);
		expect(await addBalance("site.test", USER, -300)).toBe(true);
		expect(await balance()).toBe(0);
	});

	it("credits the sats when they arrive, once, and they are revenue when spent", async () => {
		expect(await deposit(1000)).toMatchObject({ code: 200, amount: 1000, paymentRequest: "lnbc1" });
		expect(await balance()).toBe(0);
		expect(await getUnpaidTransactionsBalance()).toBe("0");
		await Promise.all([arrive("hash1"), arrive("hash1"), arrive("hash1")]);
		expect(await balance()).toBe(1000);
		expect(revenue()).toBe(0);
		expect((await check()).isPaid).toBe(true);
		expect(await balance()).toBe(900);
		expect(revenue()).toBe(100);
	});

	it("pays fifteen files with one invoice, for what the balance lacks", async () => {
		await addBalance("site.test", USER + 1, 300);
		expect(await deposit(1500, true)).toMatchObject({ code: 200, amount: 1200 });
		await arrive("hash1");
		for (let i = 1; i <= 15; i++) expect((await check("", String(i))).isPaid).toBe(true);
		expect(state.issued).toBe(1);
		expect(await deposit(100, true)).toMatchObject({ code: 200, amount: 100 });
	});

	it("asks for nothing when the balance covers it", async () => {
		await addBalance("site.test", USER, 300);
		expect(await deposit(300, true)).toMatchObject({ code: 200, amount: 0, paymentRequest: "" });
		expect(state.asked).toBe(0);
	});

	it("a file is paid once, also with two requests at the same time and the wallet down", async () => {
		await addBalance("site.test", USER, 1000);
		state.wallet = "down";
		await Promise.all([check(), check()]);
		expect((await check()).isPaid).toBe(true);
		expect(await balance()).toBe(900);
	});

	it("refuses more than a balance can hold, bad amounts and keys without an active address", async () => {
		await addBalance("site.test", USER, 4000);
		expect((await deposit(1001)).code).toBe(400);
		expect((await deposit(1000)).code).toBe(200);
		for (const amount of [0, -5, 1.5, NaN, Infinity]) expect((await deposit(amount)).code).toBe(400);
		expect((await deposit(100, false, "b")).code).toBe(403);
		expect((await deposit(100, false, "c")).code).toBe(403);
		state.max = 0;
		expect((await deposit(100)).code).toBe(403);
	});

	it("gives the same invoice again, and only a few open ones", async () => {
		await deposit(10);
		expect((await deposit(10)).paymentRequest).toBe("lnbc1");
		for (const amount of [11, 12, 13, 14]) expect((await deposit(amount)).code).toBe(200);
		expect((await deposit(15)).code).toBe(429);
		expect(state.issued).toBe(5);
	});

	it("without a wallet there is no invoice and nothing is written", async () => {
		state.wallet = "down";
		expect((await deposit(100)).code).toBe(503);
		expect(state.db.all("SELECT id FROM transactions")).toHaveLength(0);
	});

	it("prices an upload without making an invoice", async () => {
		await addBalance("site.test", USER, 150);
		const price = (id = "") => priceUpload("site.test", id, 1000, 1000, 100, "a");
		expect(await price()).toEqual({ satoshi: 100, balance: 150 });
		expect(state.asked).toBe(0);
		const { transactionid } = await check();
		expect(await price(String(transactionid))).toEqual({ satoshi: 0, balance: 50 });
	});
});

describe.skipIf(!hasSqlite)("a wallet that doesn't answer", () => {

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
		state.db = createPaymentsDb();
		state.db.run("INSERT INTO registered (id, hex, active) VALUES (1, 'a', 1)");
		state.db.run("INSERT INTO mediafiles (id, pubkey) VALUES (1, 'a')");
		Object.assign(state, { wallet: "down", issued: 0, takes: 15000, asked: 0 });
	});
	afterEach(() => { vi.useRealTimers(); });

	it("makes one request wait, not all of them, and is tried again later", async () => {
		for (let i = 0; i < 20; i++) expect(await check()).toMatchObject({ transactionid: 0, satoshi: 100 });
		expect(state.asked).toBe(1);
		vi.advanceTimersByTime(31000);
		Object.assign(state, { wallet: "unpaid", takes: 0 });
		expect((await check()).paymentRequest).toBe("lnbc1");
	});

	it("one that fails at once is asked every time", async () => {
		state.takes = 0;
		vi.advanceTimersByTime(60000);
		await check();
		await check();
		expect(state.asked).toBe(2);
	});
});

describe("what a username costs", () => {
	const price = (length: number, max = 2100) => calculateSatoshi("site.test", "reversed", length, 3, 20, max);
	afterEach(() => { state.min = 1; });

	it("goes from the highest price to the lowest", () => {
		expect([price(3), price(20)]).toEqual([2100, 1]);
		state.min = 500;
		expect([price(2), price(3), price(20), price(30)]).toEqual([2100, 2100, 500, 500]);
		expect(price(8)).toBeGreaterThan(price(9));
	});
	it("a lowest price alone doesn't charge, and never passes the highest", () => {
		state.min = 500;
		expect(price(8, 0)).toBe(0);
		expect([price(3, 100), price(20, 100)]).toEqual([100, 100]);
		expect(calculateSatoshi("other.test", "reversed", 8, 3, 20, 2100)).toBe(0);
	});
});
