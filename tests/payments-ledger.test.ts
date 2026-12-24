import { beforeEach, describe, expect, it } from "vitest";
import { addCredit, addInvoice, deleteUnpaid, PENDING_PAYMENT, replaceInvoice, settleTransaction, spendBalance, SPENDABLE_QUERY, toPaidDate } from "../src/lib/payments/ledger.js";
import { createPaymentsDb, hasSqlite } from "./payments-helpers.js";

const invoice = (hash: string) => ({ paymentRequest: "lnbc" + hash, paymentHash: hash, createdDate: new Date(), expiryDate: new Date(Date.now() + 3600000) });
const USER = 1100000001;

describe("toPaidDate", () => {
	it("reads the wallet's unix seconds, as number or text", () => {
		expect(toPaidDate(1766570400).toISOString()).toBe("2025-12-24T10:00:00.000Z");
		expect(toPaidDate("1766570400").toISOString()).toBe("2025-12-24T10:00:00.000Z");
	});
	it("is now for anything that isn't a date, an unpaid invoice's 1970 included", () => {
		for (const value of ["", null, undefined, "x", 0, new Date(0), new Date(NaN)]) {
			expect(Math.abs(toPaidDate(value).getTime() - Date.now())).toBeLessThan(5000);
		}
	});
});

describe.skipIf(!hasSqlite)("payments ledger", () => {

	let db: ReturnType<typeof createPaymentsDb>;
	const spendable = (account = USER): number => Number(db.all(SPENDABLE_QUERY, account)[0].balance);
	const entries = (id: number): number => db.all("SELECT COUNT(*) AS n FROM ledger WHERE transactionid = ?", id)[0].n;
	const unbalanced = (): any[] => db.all("SELECT transactionid FROM ledger GROUP BY transactionid HAVING SUM(debit) = 0 OR SUM(credit) = 0");
	const issue = async (file: number, sats: number, hash: string): Promise<number> => (await db.transaction(conn => addInvoice(conn, USER, sats, "mediafiles", String(file), invoice(hash)))) as number;

	beforeEach(() => {
		db = createPaymentsDb();
		db.run("INSERT INTO registered (id, hex, active) VALUES (1, 'a', 1)");
		db.run("INSERT INTO mediafiles (id, pubkey) VALUES (1, 'a'), (2, 'a')");
	});

	it("credits an invoice once, however many checks find it paid at the same time", async () => {
		const id = await issue(1, 60, "h1");
		const results = await Promise.all([1, 2, 3, 4].map(() => db.transaction(conn => settleTransaction(conn, id, "payment", 1766570400, "p"))));
		expect(results.filter(result => result == "settled")).toHaveLength(1);
		expect(results.filter(result => result == "already")).toHaveLength(3);
		expect(entries(id)).toBe(6);
		// Paying an invoice leaves the balance where it was.
		expect(spendable()).toBe(0);
		expect(db.all("SELECT paid, preimage FROM transactions WHERE id = ?", id)[0]).toMatchObject({ paid: 1, preimage: "p" });
	});

	it("leaves the invoice unpaid when its entries can't be written, to try again", async () => {
		const id = await issue(1, 60, "h1");
		let writes = 0;
		const failing = await db.transaction(conn => settleTransaction({ execute: async (sql, params) => {
			if (sql.startsWith("INSERT INTO ledger") && ++writes == 3) throw new Error("connection lost");
			return conn.execute(sql, params);
		} }, id, "payment"));
		expect(failing).toBeNull();
		expect(db.all("SELECT paid FROM transactions WHERE id = ?", id)[0].paid).toBe(0);
		expect(entries(id)).toBe(2);
		expect(await db.transaction(conn => settleTransaction(conn, id, "payment"))).toBe("settled");
	});

	it("gives back what the invoice took, whatever amount the row says", async () => {
		const id = await issue(1, 60, "h1");
		// Renewed invoices were stored in millisats.
		db.run("UPDATE transactions SET satoshi = 60000 WHERE id = ?", id);
		await db.transaction(conn => settleTransaction(conn, id, "payment"));
		expect(spendable()).toBe(0);
	});

	it("pays from the balance with exactly the price", async () => {
		await db.transaction(conn => addCredit(conn, USER, 60));
		const id = await issue(1, 60, "h1");
		expect(spendable()).toBe(60);
		expect(await db.transaction(conn => settleTransaction(conn, id, "balance"))).toBe("settled");
		expect(spendable()).toBe(0);
		expect(unbalanced()).toEqual([]);
	});

	it("doesn't spend the same balance twice", async () => {
		await db.transaction(conn => addCredit(conn, USER, 100));
		const first = await issue(1, 60, "h1");
		const second = await issue(2, 60, "h2");
		const results = await Promise.all([first, second].map(id => db.transaction(conn => settleTransaction(conn, id, "balance"))));
		expect(results).toEqual(["settled", "insufficient"]);
		expect(await db.transaction(conn => spendBalance(conn, USER, 41, "storage"))).toBe(0);
		expect(await db.transaction(conn => spendBalance(conn, USER, 40, "storage"))).toBeGreaterThan(0);
		expect(spendable()).toBe(0);
	});

	it("never pays from the shared account of guests", async () => {
		const id = await db.transaction(conn => addInvoice(conn, 1100000000, 10, "mediafiles", "1", invoice("h1"))) as number;
		db.run("INSERT INTO ledger (accountid, transactionid, debit, credit) VALUES (1100000000, 999, 0, 500)");
		expect(await db.transaction(conn => settleTransaction(conn, id, "balance"))).toBe("insufficient");
	});

	it("keeps one invoice per file when two requests ask at once", async () => {
		const ids = await Promise.all(["h1", "h2"].map(hash => issue(1, 60, hash)));
		expect(ids[0]).toBe(ids[1]);
		expect(db.all("SELECT id FROM transactions")).toHaveLength(1);
		expect(db.all("SELECT transactionid FROM mediafiles WHERE id = 1")[0].transactionid).toBe(ids[0]);
	});

	it("replaces an unpaid invoice with its entries, never a paid or changed one", async () => {
		const id = await issue(1, 60, "h1");
		expect(await db.transaction(conn => replaceInvoice(conn, id, "other", USER, 80, invoice("h2")))).toBe(false);
		expect(await db.transaction(conn => replaceInvoice(conn, id, "h1", USER, 80, invoice("h2")))).toBe(true);
		expect(db.all("SELECT SUM(debit) AS debit, SUM(credit) AS credit FROM ledger WHERE transactionid = ?", id)[0]).toMatchObject({ debit: 80, credit: 80 });
		await db.transaction(conn => settleTransaction(conn, id, "payment"));
		expect(await db.transaction(conn => replaceInvoice(conn, id, "h2", USER, 80, invoice("h3")))).toBe(false);
		expect(spendable()).toBe(0);
	});

	it("deletes unpaid invoices only", async () => {
		const paid = await issue(1, 60, "h1");
		const unpaid = await issue(2, 60, "h2");
		await db.transaction(conn => settleTransaction(conn, paid, "expenses"));
		expect(await db.transaction(conn => deleteUnpaid(conn, paid))).toBe(false);
		expect(await db.transaction(conn => deleteUnpaid(conn, unpaid))).toBe(true);
		expect(entries(unpaid)).toBe(0);
		expect(entries(paid)).toBe(6);
	});

	it("activates the registration that was waiting for the payment, and only that", async () => {
		db.run("INSERT INTO registered (id, hex, active, pendingotc, comments) VALUES (2, 'b', 0, 0, ?), (3, 'c', 0, 1, 'Pending OTC verification'), (4, 'd', 0, 0, 'switched off')", PENDING_PAYMENT);
		for (const user of [2, 3, 4]) {
			const id = await db.transaction(conn => addInvoice(conn, 1100000000 + user, 100, "registered", String(user), invoice("r" + user))) as number;
			expect(await db.transaction(conn => settleTransaction(conn, id, "payment"))).toBe("settled");
		}
		expect(db.all("SELECT active FROM registered WHERE id > 1 ORDER BY id").map(row => row.active)).toEqual([1, 0, 0]);
	});
});
