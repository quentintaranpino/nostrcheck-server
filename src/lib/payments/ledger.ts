import { accounts } from "../../interfaces/payments.js";

/**
 * The writes that move money, each one meant to run inside dbTransaction():
 * either every entry of an operation is stored or none is, and the row locks
 * make two requests for the same invoice or the same balance wait in turn.
 *
 * Locks come before the plain reads, always invoice first and account second.
 */

interface LedgerConnection {
	execute: (sql: string, params?: any[]) => Promise<any>;
}

type PaymentSource = "payment" | "expenses" | "balance";
type SettleResult = "settled" | "already" | "missing" | "insufficient";

const PENDING_PAYMENT = "Pending payment";

// What an invoice given before the upload is for (HEAD /upload): these bytes, from this key.
const uploadReference = (hash: string, pubkey: string): string => `Quote for: mediafiles:${hash}:${pubkey.slice(0, 16)}`;
const DEPOSIT = "deposit";
const ANONYMOUS_ACCOUNT = 1100000000;

// User accounts are "1100" + the registered id in six digits; the server's own have four.
const isUserAccount = (accountid: number): boolean => accountid >= ANONYMOUS_ACCOUNT;

const formatRegisteredId = (accountid: number): number =>
	Number(accountid.toString().slice(accounts[1].accountid.toString().length));

const select = async (conn: LedgerConnection, sql: string, params: any[]): Promise<any[]> => (await conn.execute(sql, params))[0] as any[];

// The wallet's date (unix seconds, as number or text) or a real date. Anything else is now.
const toPaidDate = (value: unknown): Date => {
	if (value instanceof Date && value.getTime() > 0) return value;
	const seconds = typeof value == "number" || typeof value == "string" ? Number(value) : NaN;
	return seconds > 0 && seconds < 1e11 ? new Date(seconds * 1000) : new Date();
};

const addEntry = async (conn: LedgerConnection, accountid: number, transactionid: number, debit: number, credit: number, comments: string): Promise<void> => {
	await conn.execute(
		"INSERT INTO ledger (accountid, transactionid, debit, credit, createddate, comments) VALUES (?, ?, ?, ?, ?, ?)",
		[accountid, transactionid, debit, credit, new Date(), comments.slice(0, 150)]
	);
};

const addTransactionRow = async (conn: LedgerConnection, type: string, accountid: number, satoshi: number, comments: string,
	invoice: { paymentRequest: string, paymentHash: string, createdDate: any, expiryDate: any } | null): Promise<number> => {
	const now = new Date();
	const [result] = await conn.execute(
		"INSERT INTO transactions (type, accountid, paymentrequest, paymenthash, satoshi, paid, preimage, createddate, expirydate, paiddate, comments) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		[type, accountid, invoice?.paymentRequest || "", invoice?.paymentHash || "", satoshi, invoice ? 0 : 1, "", invoice?.createdDate || now, invoice?.expiryDate || now, invoice ? null : now, comments.slice(0, 150)]
	);
	return Number(result.insertId);
};

/**
 * What an account can spend. An unpaid invoice is written as a debit when it is
 * issued: counting it made paying that same invoice from the balance need twice
 * its price.
 */
const SPENDABLE_QUERY = "SELECT COALESCE(SUM(ledger.credit), 0) - COALESCE(SUM(ledger.debit), 0) AS balance FROM ledger " +
	"LEFT JOIN transactions ON transactions.id = ledger.transactionid " +
	"WHERE ledger.accountid = ? AND (transactions.id IS NULL OR transactions.paid = 1)";

const getSpendable = async (conn: LedgerConnection, accountid: number): Promise<number> =>
	Number((await select(conn, SPENDABLE_QUERY, [accountid]))[0]?.balance) || 0;

// Payments from one balance take turns on its registered row. False when there is none.
const lockAccount = async (conn: LedgerConnection, accountid: number): Promise<boolean> => {
	if (!isUserAccount(accountid) || accountid == ANONYMOUS_ACCOUNT) return false;
	return (await select(conn, "SELECT id FROM registered WHERE id = ? FOR UPDATE", [formatRegisteredId(accountid)])).length > 0;
};

// The sats of a deposit go to the balance whole. They are revenue later, when they are spent.
const settleDeposit = async (conn: LedgerConnection, row: Record<string, unknown>, source: PaymentSource, paidDate: unknown, preimage: string): Promise<SettleResult> => {
	if (source == "balance") return "insufficient";
	const [id, accountid, amount] = [Number(row.id), Number(row.accountid), Number(row.satoshi)];
	await conn.execute("UPDATE transactions SET paid = 1, paiddate = ?, preimage = ? WHERE id = ? AND paid = 0", [toPaidDate(paidDate), (preimage || "").slice(0, 64), id]);
	await addEntry(conn, accounts[source == "expenses" ? 4 : 0].accountid, id, amount, 0, "Deposit to account: " + accountid);
	await addEntry(conn, accountid, id, 0, amount, "Deposit: " + id);
	return "settled";
};

/**
 * Marks an invoice as paid and writes its entries, once: a second call for the
 * same invoice finds it paid and writes nothing.
 *
 * - payment: the sats arrived in the wallet.
 * - expenses: the server pays for the user.
 * - balance: the user pays with the balance; refused when it isn't enough.
 *
 * A registration that was only waiting for this payment becomes active.
 */
const settleTransaction = async (conn: LedgerConnection, transactionid: number, source: PaymentSource, paidDate: unknown = null, preimage: string = ""): Promise<SettleResult> => {

	const [row] = await select(conn, "SELECT id, type, accountid, satoshi, paid FROM transactions WHERE id = ? FOR UPDATE", [transactionid]);
	if (!row) return "missing";
	if (Number(row.paid) == 1) return "already";
	if (row.type == DEPOSIT) return await settleDeposit(conn, row, source, paidDate, preimage);

	const accountid = Number(row.accountid);
	if (source == "balance" && !await lockAccount(conn, accountid)) return "insufficient";

	// What the invoice took from the user when it was issued is exactly what its payment gives
	// back, whatever transactions.satoshi says (a renewed invoice could have changed it).
	const debts = (await select(conn, "SELECT accountid, SUM(debit) - SUM(credit) AS owed FROM ledger WHERE transactionid = ? GROUP BY accountid", [transactionid]))
		.map(debt => ({ accountid: Number(debt.accountid), owed: Number(debt.owed) }))
		.filter(debt => isUserAccount(debt.accountid) && debt.owed > 0);
	const amount = debts.reduce((sum, debt) => sum + debt.owed, 0) || Number(row.satoshi);

	if (source == "balance") {
		if (debts.length != 1 || debts[0].accountid != accountid) return "insufficient";
		if (await getSpendable(conn, accountid) < amount) return "insufficient";
	}

	await conn.execute("UPDATE transactions SET paid = 1, paiddate = ?, preimage = ? WHERE id = ? AND paid = 0", [toPaidDate(paidDate), (preimage || "").slice(0, 64), transactionid]);

	if (source == "payment") await addEntry(conn, accounts[0].accountid, transactionid, amount, 0, "Receipt of invoice payment " + transactionid);
	if (source == "expenses") await addEntry(conn, accounts[4].accountid, transactionid, amount, 0, "Expense for adding credit to account: " + accountid);
	if (source != "balance") {
		for (const debt of debts) await addEntry(conn, debt.accountid, transactionid, 0, debt.owed, "Payment received for invoice: " + transactionid);
	}
	await addEntry(conn, accounts[2].accountid, transactionid, amount, 0, "Clear Accounts Receivable for invoice payment " + transactionid);
	await addEntry(conn, accounts[3].accountid, transactionid, 0, amount, "Revenue from invoice payment " + transactionid);

	// By id: an UPDATE on transactionid, which has no index, would lock the whole table.
	for (const registered of await select(conn, "SELECT id FROM registered WHERE transactionid = ?", [transactionid])) {
		await conn.execute("UPDATE registered SET active = 1, comments = '' WHERE id = ? AND active = 0 AND pendingotc = 0 AND comments = ?", [registered.id, PENDING_PAYMENT]);
	}

	return "settled";
};

/**
 * Stores a new invoice, its entries and the link from the row it is for. When
 * another request gave that row an invoice meanwhile, that one is kept.
 *
 * @param originTable - Must come from tableCalculateMode.
 * @param reference - Kept as the comment of an invoice that has no row yet, see claimInvoice.
 * @returns The id of the transaction the row ends up with.
 */
const addInvoice = async (conn: LedgerConnection, accountid: number, satoshi: number, originTable: string, originId: string,
	invoice: { paymentRequest: string, paymentHash: string, createdDate: any, expiryDate: any }, reference: string = ""): Promise<number> => {

	const [origin] = originId ? await select(conn, `SELECT id, transactionid FROM ${originTable} WHERE id = ? FOR UPDATE`, [originId]) : [];
	if (origin && Number(origin.transactionid) > 0) {
		const [current] = await select(conn, "SELECT id FROM transactions WHERE id = ?", [origin.transactionid]);
		if (current) return Number(current.id);
	}

	const transactionid = await addTransactionRow(conn, "invoice", accountid, satoshi, reference || "Invoice for: " + originTable + ":" + originId, invoice);
	await addEntry(conn, accountid, transactionid, satoshi, 0, "invoice for " + originTable + ":" + originId);
	await addEntry(conn, accounts[2].accountid, transactionid, 0, satoshi, "Accounts Receivable for " + originTable + ":" + originId);
	if (origin) await conn.execute(`UPDATE ${originTable} SET transactionid = ? WHERE id = ?`, [transactionid, originId]);
	return transactionid;
};

// The invoice of a deposit. No entries until it is paid: nobody owes it.
const addDeposit = async (conn: LedgerConnection, accountid: number, satoshi: number,
	invoice: { paymentRequest: string, paymentHash: string, createdDate: any, expiryDate: any }): Promise<number> =>
	await addTransactionRow(conn, DEPOSIT, accountid, satoshi, "Deposit to account: " + accountid, invoice);

/**
 * Gives an invoice asked for in advance to the row it was for. Once: the reference
 * goes, so the same payment can't be used for a second row.
 *
 * @param reference - What addInvoice stored: the invoice of something else is refused.
 * @param satoshi - The price now: an invoice for less is refused.
 * @returns False when it can't be used; nothing changes.
 */
const claimInvoice = async (conn: LedgerConnection, transactionid: number, reference: string, satoshi: number, originTable: string, originId: string): Promise<boolean> => {
	const [row] = await select(conn, "SELECT comments, satoshi FROM transactions WHERE id = ? FOR UPDATE", [transactionid]);
	if (!row || !reference || row.comments != reference || Number(row.satoshi) < satoshi) return false;
	await conn.execute("UPDATE transactions SET comments = ? WHERE id = ?", ["Invoice for: " + originTable + ":" + originId, transactionid]);
	await conn.execute(`UPDATE ${originTable} SET transactionid = ? WHERE id = ?`, [transactionid, originId]);
	return true;
};

/**
 * Puts a new Lightning invoice in the place of an expired one. Nothing changes
 * when the old one was paid or already replaced meanwhile.
 *
 * @param accountid - The account it belongs to now, 0 to leave it where it is.
 */
const replaceInvoice = async (conn: LedgerConnection, transactionid: number, oldHash: string, accountid: number, satoshi: number,
	invoice: { paymentRequest: string, paymentHash: string, createdDate: any, expiryDate: any }): Promise<boolean> => {

	const [row] = await select(conn, "SELECT accountid, paid, paymenthash FROM transactions WHERE id = ? FOR UPDATE", [transactionid]);
	if (!row || Number(row.paid) == 1 || (row.paymenthash || "") != oldHash) return false;

	const owner = accountid > ANONYMOUS_ACCOUNT ? accountid : Number(row.accountid);
	await conn.execute("UPDATE transactions SET paymentrequest = ?, paymenthash = ?, createddate = ?, expirydate = ?, satoshi = ?, accountid = ? WHERE id = ?",
		[invoice.paymentRequest, invoice.paymentHash, invoice.createdDate, invoice.expiryDate, satoshi, owner, transactionid]);

	// The entries follow the new price and owner.
	for (const entry of await select(conn, "SELECT id, accountid, debit FROM ledger WHERE transactionid = ?", [transactionid])) {
		if (isUserAccount(Number(entry.accountid)) && Number(entry.debit) > 0) await conn.execute("UPDATE ledger SET accountid = ?, debit = ? WHERE id = ?", [owner, satoshi, entry.id]);
		else if (Number(entry.accountid) == accounts[2].accountid) await conn.execute("UPDATE ledger SET credit = ? WHERE id = ?", [satoshi, entry.id]);
	}
	return true;
};

const deleteEntries = async (conn: LedgerConnection, transactionid: number): Promise<void> => {
	for (const entry of await select(conn, "SELECT id FROM ledger WHERE transactionid = ?", [transactionid])) {
		await conn.execute("DELETE FROM ledger WHERE id = ?", [entry.id]);
	}
};

/**
 * Deletes an unpaid invoice and its entries.
 * @returns False when it was paid meanwhile; it stays.
 */
const deleteUnpaid = async (conn: LedgerConnection, transactionid: number): Promise<boolean> => {
	const [row] = await select(conn, "SELECT paid FROM transactions WHERE id = ? FOR UPDATE", [transactionid]);
	if (!row) return true;
	if (Number(row.paid) == 1) return false;
	await deleteEntries(conn, transactionid);
	await conn.execute("DELETE FROM transactions WHERE id = ?", [transactionid]);
	return true;
};

/**
 * An unpaid invoice nobody waits for any more, that can still be paid: its sats
 * would go to the balance of who asked for it, like any deposit.
 * @returns False when it was paid meanwhile; it stays as it was.
 */
const turnIntoDeposit = async (conn: LedgerConnection, transactionid: number): Promise<boolean> => {
	const [row] = await select(conn, "SELECT paid, accountid FROM transactions WHERE id = ? FOR UPDATE", [transactionid]);
	if (!row) return true;
	if (Number(row.paid) == 1) return false;
	await deleteEntries(conn, transactionid);
	await conn.execute("UPDATE transactions SET type = ?, comments = ? WHERE id = ?", [DEPOSIT, "Deposit to account: " + row.accountid, transactionid]);
	return true;
};

// Credit given by the server: Expenses to the user account.
const addCredit = async (conn: LedgerConnection, accountid: number, amount: number): Promise<number> => {
	const transactionid = await addTransactionRow(conn, "credit", accountid, amount, "", null);
	await addEntry(conn, accounts[4].accountid, transactionid, amount, 0, "Expense for adding credit to account: " + accountid);
	await addEntry(conn, accountid, transactionid, 0, amount, "Credit added to account: " + accountid);
	return transactionid;
};

// Balance spent on something without an invoice. 0 when there isn't enough.
const spendBalance = async (conn: LedgerConnection, accountid: number, amount: number, comments: string): Promise<number> => {
	if (!await lockAccount(conn, accountid)) return 0;
	if (await getSpendable(conn, accountid) < amount) return 0;
	const transactionid = await addTransactionRow(conn, "debit", accountid, amount, comments, null);
	await addEntry(conn, accountid, transactionid, amount, 0, comments);
	await addEntry(conn, accounts[3].accountid, transactionid, 0, amount, "Revenue: " + comments);
	return transactionid;
};

/**
 * Takes an amount from the accounts of one key, as much as each has, in order.
 * Throws when together they don't have enough, so the transaction undoes it all.
 * @returns The id of the first payment written.
 */
const spendFromAccounts = async (conn: LedgerConnection, accountids: number[], amount: number, comments: string): Promise<number> => {
	let left = amount;
	let first = 0;
	for (const accountid of [...accountids].sort((a, b) => a - b)) {
		if (left <= 0) break;
		if (!await lockAccount(conn, accountid)) continue;
		const take = Math.min(left, await getSpendable(conn, accountid));
		if (take <= 0) continue;
		const transactionid = await spendBalance(conn, accountid, take, comments);
		if (!transactionid) throw new Error(`account ${accountid} could not pay ${take}`);
		first = first || transactionid;
		left -= take;
	}
	if (left > 0) throw new Error(`${left} sats short`);
	return first;
};

export { LedgerConnection, PaymentSource, SettleResult, PENDING_PAYMENT, uploadReference, DEPOSIT, ANONYMOUS_ACCOUNT, formatRegisteredId, toPaidDate, SPENDABLE_QUERY, settleTransaction, addInvoice, addDeposit, claimInvoice, spendFromAccounts, replaceInvoice, deleteUnpaid, turnIntoDeposit, addCredit, spendBalance };
