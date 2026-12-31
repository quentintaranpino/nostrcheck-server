import { accounts, emptyInvoice, emptyTransaction, INVOICE_SECONDS, Invoice, InvoiceStatus, tableCalculateMode, Transaction } from "../../interfaces/payments.js";
import { dbMultiSelect, dbSelect, dbTransaction, dbUpdate, dbUpdateByIds } from "../database/core.js"
import { logger, logMeasure } from "../logger.js";
import { sendMessage } from "../nostr/NIP04.js";
import { addCredit, addInvoice, claimInvoice, deleteUnpaid, DEPOSIT, formatRegisteredId, PaymentSource, replaceInvoice, LedgerConnection, settleTransaction, SPENDABLE_QUERY, spendFromAccounts, turnIntoDeposit } from "./ledger.js";
import { generateNwcInvoice, isInvoicePaidNwc } from "../nostr/NIP47.js";
import { generateLNBitsInvoice, isInvoicePaidLNbits } from "./lnbits.js";
import { getConfig, getTenants, isModuleEnabled } from "../config/core.js";
import { noteSale } from "../visits.js";

// How long after its expiry an invoice can still be replaced or deleted: a payment
// that was on its way when it expired gets this time to arrive.
const EXPIRY_GRACE_MS = 60 * 1000;

const isExpired = (transaction: Transaction): boolean => {
    const expiry = transaction.expiryDate ? new Date(transaction.expiryDate).getTime() : 0;
    return isNaN(expiry) || expiry + EXPIRY_GRACE_MS < Date.now();
}

// A wallet that took this long to say nothing is left alone for a while: everyone
// after the first gets the answer for "no wallet" at once instead of waiting too.
const SLOW_WALLET_MS = 4000;
const WALLET_PAUSE_MS = 30 * 1000;
let walletPausedUntil = 0;

const _askWallet = async <T>(ask: () => Promise<T>, failed: (answer: T) => boolean, noAnswer: T): Promise<T> => {
    if (Date.now() < walletPausedUntil) return noAnswer;
    const started = Date.now();
    const answer = await ask();
    if (!failed(answer)) walletPausedUntil = 0;
    else if (Date.now() - started >= SLOW_WALLET_MS) {
        walletPausedUntil = Date.now() + WALLET_PAUSE_MS;
        logger.warn(`askWallet - The wallet is not answering, not asking again for ${WALLET_PAUSE_MS / 1000} seconds`);
    }
    return answer;
}

/**
 * The transaction that pays for a row, with an invoice that can still be paid. A
 * row without one gets it, and so does one whose invoice expired, but only once
 * the wallet says that invoice was never paid.
 *
 * @returns The transaction. When there is nothing to pay, an empty one with satoshi 0. When the
 * invoice could not be made, an empty one with the price in satoshi.
 */
const checkTransaction = async (tenant: string, transactionid : string, originId: string, originTable : string, size: number, minSize: number, maxSize: number, maxSatoshi: number,  pubkey : string): Promise<Transaction> => {

    if (!isModuleEnabled("payments", tenant)) {
        return {...emptyTransaction};
    }

    const satoshi = _calculateSatoshi(tableCalculateMode[originTable], size,minSize, maxSize, maxSatoshi, _minSatoshi(tenant));
    if (satoshi == 0) {
        return {...emptyTransaction};
    }

    let transaction = await _getTransaction(transactionid);
    if (transaction.transactionid == 0 && originId) {
        // The caller doesn't always know the invoice its row has.
        const origin = await dbMultiSelect(["transactionid"], originTable, "id = ?", [originId], true);
        transaction = await _getTransaction(origin[0]?.transactionid?.toString() || "0");
    }

    if (transaction.transactionid != 0) {

        if (transaction.isPaid) return transaction;

        // The wallet decides before anything replaces this invoice or pays it another way:
        // its payment may have arrived without being collected yet.
        const expired = transaction.paymentHash == "" || isExpired(transaction);
        const enoughBalance = await _hasBalance(transaction.accountid, transaction.satoshi);
        if (!expired && !enoughBalance) return transaction;

        if (transaction.paymentHash != "") {
            const status = await _isInvoicePaid(transaction.paymentHash);
            if (status.status == "paid") {
                await _settle(transaction.transactionid, "payment", status.paiddate, status.preimage);
                return await _getTransaction(transaction.transactionid.toString());
            }
            if (status.status == "unknown") {
                logger.warn(`checkTransaction - The wallet did not say whether invoice ${transaction.transactionid} is paid, it stays as it is`);
                return transaction;
            }
        }

        if (enoughBalance && await _payFromUserBalance(transaction)) return await _getTransaction(transaction.transactionid.toString());
        if (!expired) return transaction;
    }

    // With enough balance there is no need for an invoice, nor for a wallet that answers.
    else if (originTable == "mediafiles" && originId) {
        const bought = await _buyFromBalance(tenant, originId, satoshi, pubkey);
        if (bought) return await _getTransaction(bought.toString());
    }

    // A new invoice, or a new one in the place of the expired one.
    const accountid = await _originAccount(originTable, originId, pubkey);
    const invoiceId = await generateInvoice(accountid, satoshi, originTable, originId, transaction, pubkey);
    if (invoiceId == 0) return transaction.transactionid != 0 ? transaction : {...emptyTransaction, satoshi};

    transaction = await _getTransaction(invoiceId.toString());
    if (transaction.transactionid == 0 || transaction.isPaid) return transaction;

    if (await _hasBalance(transaction.accountid, transaction.satoshi) && await _payFromUserBalance(transaction)) {
        return await _getTransaction(invoiceId.toString());
    }

    if (getConfig(null, ["payments", "sendMessageToPubkey"]) == true) {
        await sendMessage(`Hi, here’s your invoice from ${getConfig(null, ["server", "host"])} service (${transaction.satoshi} satoshi). We appreciate your payment, thanks!`, pubkey, tenant)
        await sendMessage(transaction.paymentRequest, pubkey, tenant)
    }

    return transaction;

}

/**
 * What an upload that hasn't arrived yet will cost. It never spends the balance:
 * the upload does, and asking first must not make it pay twice.
 *
 * @param transactionid - The invoice this key already has for the file, if any.
 * @param reference - What the invoice is for. The same one comes back while it can be
 * paid, and only the upload that gives the same reference can use it (claimTransaction).
 * @returns As checkTransaction. isPaid too when the balance will cover it.
 */
const quoteTransaction = async (tenant: string, transactionid: string, reference: string, originTable: string, size: number, maxSize: number, maxSatoshi: number, pubkey: string): Promise<Transaction> => {

    if (!isModuleEnabled("payments", tenant)) return {...emptyTransaction};
    const satoshi = _calculateSatoshi(tableCalculateMode[originTable], size, 0, maxSize, maxSatoshi);
    if (satoshi == 0) return {...emptyTransaction};

    let transaction = await _getTransaction(transactionid);
    if (transaction.transactionid != 0) {
        if (transaction.isPaid || !isExpired(transaction)) return transaction;
        if (await _hasBalance(transaction.accountid, transaction.satoshi)) return {...emptyTransaction};
        return await checkTransaction(tenant, transactionid, "", originTable, size, 0, maxSize, maxSatoshi, pubkey);
    }

    if (await getKeyBalance(tenant, pubkey) >= satoshi) return {...emptyTransaction};
    const accountid = await _originAccount(originTable, "", pubkey);

    const quotes = await dbMultiSelect(["id"], "transactions", "comments = ? AND satoshi >= ? ORDER BY id DESC", [reference, satoshi], false);
    for (const quote of quotes) {
        transaction = await _getTransaction(quote.id.toString());
        if (transaction.transactionid != 0 && (transaction.isPaid || !isExpired(transaction))) return transaction;
    }

    const invoiceId = await generateInvoice(accountid, satoshi, originTable, "", {...emptyTransaction}, pubkey, reference);
    return invoiceId == 0 ? {...emptyTransaction, satoshi} : await _getTransaction(invoiceId.toString());
}

/**
 * Links the invoice of a quote to the row that arrived, when it is for the same
 * thing, for enough, and nothing used it before.
 * @returns The id of the transaction, 0 if that payment isn't for this row.
 */
const claimTransaction = async (paymentHash: string, reference: string, originTable: string, originId: string, size: number, maxSize: number, maxSatoshi: number): Promise<number> => {
    const [quote] = await dbMultiSelect(["id"], "transactions", "paymenthash = ?", [paymentHash], true);
    if (!quote) return 0;
    const satoshi = _calculateSatoshi(tableCalculateMode[originTable], size, 0, maxSize, maxSatoshi);
    const claimed = await dbTransaction(`claim ${quote.id} for ${originTable}:${originId}`, conn => claimInvoice(conn, Number(quote.id), reference, satoshi, originTable, originId));
    return claimed ? Number(quote.id) : 0;
}

/**
 * The same without its proof: the page was closed after paying, or the wallet gave none.
 * The reference says the key, and the upload is signed by it.
 */
const claimPaidQuote = async (reference: string, originTable: string, originId: string, size: number, maxSize: number, maxSatoshi: number): Promise<number> => {
    const satoshi = _calculateSatoshi(tableCalculateMode[originTable], size, 0, maxSize, maxSatoshi);
    if (satoshi == 0) return 0;
    for (const quote of await dbMultiSelect(["id"], "transactions", "comments = ? AND paid = 1 AND satoshi >= ? ORDER BY id ASC", [reference, satoshi], false)) {
        if (await dbTransaction(`claim ${quote.id} for ${originTable}:${originId}`, conn => claimInvoice(conn, Number(quote.id), reference, satoshi, originTable, originId))) return Number(quote.id);
    }
    return 0;
}

/** What was paid for something that could not be done is good for the next try. */
const returnToQuote = async (transactionid: number, reference: string): Promise<boolean> =>
    await dbUpdate("transactions", { comments: reference }, ["id", "paid"], [transactionid, 1]);

/**
 * What an upload costs and what the key can spend, for our own page: it adds up
 * several files and pays them with one deposit, so no invoice is made here.
 */
const priceUpload = async (tenant: string, transactionid: string, size: number, maxSize: number, maxSatoshi: number, pubkey: string): Promise<{ satoshi: number, balance: number }> => {
    if (!isModuleEnabled("payments", tenant)) return { satoshi: 0, balance: 0 };
    const satoshi = _calculateSatoshi(tableCalculateMode["mediafiles"], size, 0, maxSize, maxSatoshi);
    const transaction = satoshi > 0 ? await _getTransaction(transactionid) : {...emptyTransaction};
    return {
        satoshi: transaction.transactionid == 0 ? satoshi : transaction.isPaid ? 0 : transaction.satoshi,
        balance: await getKeyBalance(tenant, pubkey),
    };
}

/** The unpaid ones among some transactions, for listings: from the database only, the wallet isn't asked. */
const getUnpaidInvoices = async (tenant: string, transactionids: unknown[]): Promise<Map<number, { paymentRequest: string, expired: boolean }>> => {
    const unpaid = new Map<number, { paymentRequest: string, expired: boolean }>();
    const ids = [...new Set(transactionids.map(Number).filter(id => id > 0))];
    if (!isModuleEnabled("payments", tenant)) return unpaid;
    for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const rows = await dbMultiSelect(["id", "paymentrequest", "expirydate"], "transactions", `paid = 0 AND id IN (${chunk.map(() => "?").join(", ")})`, chunk, false);
        for (const row of rows) unpaid.set(Number(row.id), { paymentRequest: row.paymentrequest || "", expired: isExpired({...emptyTransaction, expiryDate: row.expirydate}) });
    }
    return unpaid;
}

// Each registered row has its own account. A registration pays from the row being
// registered, anything else from the first address of the key.
const _originAccount = async (originTable: string, originId: string, pubkey: string): Promise<number> => {
    if (originTable == "registered" && Number(originId) > 0) return formatAccountNumber(Number(originId));
    return formatAccountNumber(Number(await dbSelect("SELECT id FROM registered WHERE hex = ?", "id", [pubkey])) || 0);
}

// The accounts of a key, one for each of its addresses.
const _keyAccounts = async (pubkey: string): Promise<number[]> =>
    (await dbMultiSelect(["id"], "registered", "hex = ? ORDER BY id ASC", [pubkey], false)).map(row => formatAccountNumber(Number(row.id)));

/** What a key can spend with all its addresses together. */
const getKeyBalance = async (tenant: string, pubkey: string): Promise<number> => {
    let total = 0;
    for (const accountid of await _keyAccounts(pubkey)) total += Math.max(0, await getSpendableBalance(tenant, accountid));
    return total;
}

// Pays a file that has no invoice yet. 0 when the balance isn't enough or another request paid it meanwhile.
const _buyFromBalance = async (tenant: string, fileid: string, satoshi: number, pubkey: string): Promise<number> => {
    if (await getKeyBalance(tenant, pubkey) < satoshi) return 0;
    let transactionid = 0;
    const paid = await payFromBalance(tenant, await _keyAccounts(pubkey), satoshi, "Upload: mediafiles:" + fileid, async (conn, payment) => {
        const [rows] = await conn.execute("SELECT transactionid FROM mediafiles WHERE id = ? FOR UPDATE", [fileid]);
        if (!rows[0] || Number(rows[0].transactionid) > 0) throw new Error(`file ${fileid} is gone or has a payment already`);
        await conn.execute("UPDATE mediafiles SET transactionid = ? WHERE id = ?", [payment, fileid]);
        transactionid = payment;
    });
    return paid ? transactionid : 0;
}

// Writes the payment of a transaction. True when it is paid, now or before.
const _settle = async (transactionid: number, source: PaymentSource, paidDate: unknown = null, preimage: string = ""): Promise<boolean> => {

    const result = await dbTransaction(`settle ${transactionid} from ${source}`, conn => settleTransaction(conn, transactionid, source, paidDate, preimage));
    if (result == "settled") logger.info(`settle - Transaction paid: ${transactionid}, from: ${source}`);
    if (result == null || result == "missing") logger.error(`settle - Transaction ${transactionid} could not be marked as paid (${result ?? "database error"})`);

    // Refreshes registered.balance.
    if (result == "settled") {
        const transaction = await _getTransaction(transactionid.toString());
        const name = source == "expenses" ? null : await _registeredName(transaction.comments);
        if (name) noteSale("paid", name.domain);
    }
    return result == "settled" || result == "already";
}

const _hasBalance = async (accountid: number, satoshi: number): Promise<boolean> => {
    if (accountid <= 1100000000) return false;
    return Number(await dbSelect(SPENDABLE_QUERY, "balance", [accountid.toString()])) >= satoshi;
}

const _payFromUserBalance = async (transaction: Transaction): Promise<boolean> => {
    const paid = await _settle(transaction.transactionid, "balance");
    if (paid) logger.info(`checkTransaction - Paid invoice with user balance, satoshi: ${transaction.satoshi} transactionid: ${transaction.transactionid} Accountid: ${transaction.accountid}`);
    return paid;
}

// The name an invoice is for, null when it is for something else.
const _registeredName = async (comments: string): Promise<{ username: string, domain: string } | null> => {
    const [, id] = /^Invoice for: registered:(\d+)$/.exec(comments || "") || [];
    if (!id) return null;
    const [row] = await dbMultiSelect(["username", "domain"], "registered", "id = ?", [id], true);
    return row ? { username: String(row.username), domain: String(row.domain) } : null;
}

/**
 * Asks the wallet for an invoice. Null when there is none.
 * @param purpose - What it is for and who asked, for the log.
 * @param description - What it is for, in the wallet of who pays.
 */
const requestInvoice = async (satoshi: number, purpose: string, seconds: number = INVOICE_SECONDS, description: string = ""): Promise<Invoice | null> => {

    const LNAddress = getConfig(null, ["payments", "LNAddress"]);
    if (!LNAddress) {
        logger.error(`requestInvoice - LNAddress not set in config file. Cannot generate invoice.`);
        return null;
    }

    if (!(satoshi > 0)) return null;

    const lnurl = `https://${LNAddress.split("@")[1]}/.well-known/lnurlp/${LNAddress.split("@")[0]}`
    const lnbits = getConfig(null, ["payments", "paymentProvider"]) == 'lnbits';
    const invoice = await _askWallet<Invoice>(() => lnbits ? generateLNBitsInvoice(satoshi, description, seconds) : generateNwcInvoice(lnurl, satoshi, seconds, description), answer => !answer.paymentRequest, {...emptyInvoice});
    if (!invoice.paymentRequest || !invoice.paymentHash) {
        logger.warn(`requestInvoice - No invoice of ${satoshi} sats for ${purpose}`);
        return null;
    }
    // Unpaid ones are deleted later: this is what stays of them.
    logMeasure(`requestInvoice - Invoice of ${satoshi} sats for ${purpose}`);
    return invoice;
}

/**
 * Asks the wallet for an invoice and stores it: for the first time, or over the
 * one of `current` when it has a transaction already.
 * @returns The id of the transaction, 0 if there is no invoice.
 */
const generateInvoice = async (accountid: number, satoshi: number, originTable : string, originId : string, current: Transaction, pubkey: string, reference: string = "") : Promise<number> => {

    const name = originTable == "registered" ? await _registeredName(`Invoice for: registered:${originId}`) : null;
    const description = name ? `${name.username}@${name.domain}, paid once` : `Files on ${getConfig(null, ["server", "host"])}`;
    const invoice = await requestInvoice(satoshi, `${originTable}:${originId || "quote"} account: ${accountid} | ${pubkey}`, INVOICE_SECONDS, description);
    if (!invoice) return 0;

    if (current.transactionid != 0) {
        const replaced = await dbTransaction(`replace invoice ${current.transactionid}`, conn => replaceInvoice(conn, current.transactionid, current.paymentHash, accountid, satoshi, invoice));
        if (replaced == null) return 0;
        // Not replaced: another request paid or renewed it, the caller reads that one.
        if (replaced) logger.info(`generateInvoice - Updated invoice for account: ${accountid} transactionid: ${current.transactionid}`);
        return current.transactionid;
    }

    const transactionid = await dbTransaction(`invoice for ${originTable}:${originId}`, conn => addInvoice(conn, accountid, satoshi, originTable, originId, invoice, reference));
    if (!transactionid) return 0;
    if (name) noteSale("invoice", name.domain);
    logger.info(`generateInvoice - New invoice generated for account: ${accountid} satoshi: ${satoshi} transactionid: ${transactionid}, origin: ${originTable}:${originId}`);
    return transactionid;
}

/**
 * Lets go of the invoice of something that is being removed: deletes it if it
 * expired and the wallet says it was never paid.
 *
 * @returns gone: deleted, or there was none. paid: it is paid, keep what it paid for.
 * pending: it can still be paid or the wallet didn't answer, try later.
 */
const releaseTransaction = async (transactionid: number) : Promise<"gone" | "paid" | "pending"> => {

    if (!transactionid) return "gone";
    const [row] = await dbMultiSelect(["transactions.id AS id", "transactions.paid AS paid", "transactions.paymenthash AS paymenthash", "transactions.expirydate AS expirydate"], "(SELECT 1 AS ok) AS probe LEFT JOIN transactions ON transactions.id = ?", "1 = 1", [transactionid], true);
    // There is always a row: without one the query failed, and what was paid could be deleted.
    if (!row) return "pending";
    if (row.id == null) return "gone";
    if (Number(row.paid) == 1) return "paid";

    if (row.paymenthash) {
        if (!isExpired({...emptyTransaction, expiryDate: row.expirydate})) return "pending";
        const status = await _isInvoicePaid(row.paymenthash);
        if (status.status == "paid") return await _settle(transactionid, "payment", status.paiddate, status.preimage) ? "paid" : "pending";
        if (status.status == "unknown") return "pending";
    }

    return await deleteTransaction(transactionid) ? "gone" : "pending";
}

/**
 * Lets go of the invoice of a registration that is changing its name, before it
 * expires too. Paid later by mistake, its sats go to the balance.
 *
 * @returns False when it is paid: the name it was for is theirs.
 */
const leaveTransaction = async (transactionid: number) : Promise<boolean> => {

    if (!transactionid) return true;
    const [row] = await dbMultiSelect(["paid", "paymenthash"], "transactions", "id = ?", [transactionid], true);
    if (Number(row?.paid) == 1) return false;
    if (row?.paymenthash) {
        const status = await _isInvoicePaid(row.paymenthash);
        if (status.status == "paid" && await _settle(transactionid, "payment", status.paiddate, status.preimage)) return false;
    }
    return await dbTransaction(`leave ${transactionid}`, conn => turnIntoDeposit(conn, transactionid)) == true;
}

const deleteTransaction = async (transactionid: number) : Promise<boolean> => {

    const deleted = await dbTransaction(`delete ${transactionid}`, conn => deleteUnpaid(conn, transactionid));
    if (!deleted) {
        logger.error(`deleteTransaction - Error deleting transaction: ${transactionid}`);
        return false;
    }

    const mediafiles = await dbMultiSelect(["id"], "mediafiles", "transactionid = ?", [transactionid.toString()], false);
    if (mediafiles.length > 0) await dbUpdateByIds("mediafiles", {"transactionid" : null}, mediafiles.map(file => Number(file.id)));

    logger.debug(`deleteTransaction - Transaction deleted: ${transactionid}`);
    return true;
}

const _getBalance = async (accountid: number) : Promise<number> => {
    
    if (!accountid)  return 0;
    
    const result = Number(await dbSelect("SELECT SUM(credit) - SUM(debit) as 'balance' FROM ledger WHERE ledger.accountid = ?", "balance", [accountid.toString()])) || 0;
    logger.debug(`getBalance - Balance for account: ${accountid} : ${result}`);
    if (accountid.toString().length > 4 && accountid != 1100000000){
        const updateBalance = await dbUpdate("registered", {"balance" : result.toString()}, ["id"], [formatRegisteredId(accountid)]);
        if (updateBalance) return result;
        logger.error(`getBalance - Error updating balance for account: ${accountid}`);
    }
    return result;
}

const getBalance = async (tenant: string, accountid: number) : Promise<number> => {
    if (!isModuleEnabled("payments", tenant)) return 0;
    return await _getBalance(accountid);
}

const _addBalance = async (tenant: string, accountid: number, amount: number) : Promise<boolean> => {

    amount = Number(amount);
    if (!accountid || !amount || !Number.isSafeInteger(amount)) return false;
    if ((await dbMultiSelect(["id"], "registered", "id = ?", [formatRegisteredId(accountid)], true)).length == 0) return false;
    // Taking away is how an account is emptied, never below zero.
    if (amount < 0 && await _getBalance(accountid) + amount < 0) return false;

    const transaction = await dbTransaction(`add balance to ${accountid}`, conn => addCredit(conn, accountid, amount));
    if (!transaction) return false;

    logger.debug(`addBalance - Balance added to account: ${accountid} amount: ${amount}, transaction: ${transaction}`);

    // Update the balance for the account
    await getBalance(tenant, accountid);
    return true;
}

const addBalance = async (tenant: string, accountid: number, amount: number) : Promise<boolean> => {
    if (!isModuleEnabled("payments", tenant)) return false;
    return await _addBalance(tenant, accountid, amount);
}

/** What an account can spend: unpaid invoices don't count against it, as they do in getBalance. */
const getSpendableBalance = async (tenant: string, accountid: number): Promise<number> => {
    if (!isModuleEnabled("payments", tenant) || accountid <= 1100000000) return 0;
    return Number(await dbSelect(SPENDABLE_QUERY, "balance", [accountid.toString()])) || 0;
}

/**
 * Takes `amount` sats from the balance of a key's accounts as revenue: a paid
 * debit transaction for each, the account debited and Revenue credited. All or
 * nothing, together with what it pays for, and never more than they have.
 *
 * @param deliver - Writes what is being bought, on the same database transaction. Gets the id of the payment.
 */
const payFromBalance = async (tenant: string, accountids: number[], amount: number, comments: string, deliver: (conn: LedgerConnection, transactionid: number) => Promise<unknown>) : Promise<boolean> => {
    if (!isModuleEnabled("payments", tenant) || !accountids.length || !(amount > 0)) return false;

    const paid = await dbTransaction(`balance payment of ${accountids.join(", ")}`, async conn => {
        await deliver(conn, await spendFromAccounts(conn, accountids, amount, comments));
        return true;
    });
    if (!paid) {
        logger.error(`payFromBalance - Nothing taken from accounts: ${accountids.join(", ")}, amount: ${amount}`);
        return false;
    }

    for (const accountid of accountids) await getBalance(tenant, accountid);
    logger.info(`payFromBalance - ${amount} sats from accounts ${accountids.join(", ")}: ${comments}`);
    return true;
}

const getPendingInvoices = async () : Promise<Invoice[]> => {

    const result = await dbMultiSelect(["id", "accountid", "paymentrequest", "paymenthash",  "satoshi", "preimage", "createddate", "expirydate", "paiddate", "comments"],
                                                            "transactions",
                                                            "paid = ?", 
                                                            [0], false);
    const invoices : Invoice[] = [];
    result.forEach(async invoice => {
        const {id, accountid, paymentrequest, paymenthash, satoshi, preimage, createddate, expirydate, paiddate, comments} = invoice
        invoices.push({
            transactionid: Number(id),
            accountid: Number(accountid),
            paymentRequest: paymentrequest,
            paymentHash: paymenthash,
            satoshi: Number(satoshi),
            isPaid: false,
            preimage: preimage,
            createdDate: new Date(createddate),
            expiryDate: new Date(expirydate),
            paidDate: new Date(paiddate),
            description: comments
        });
    })
    return invoices;
}

const _getInvoice = async ( payment_hash: string) : Promise<Invoice> => {

    if (!payment_hash || payment_hash == "0")  return {...emptyInvoice};

    const result = await dbMultiSelect(["id", "accountid", "paymentrequest", "paymenthash", "satoshi", "paid", "preimage", "createddate", "expirydate", "paiddate", "comments"],
                                                    "transactions",
                                                    "paymenthash = ?", 
                                                    [payment_hash], true);
    if (result.length == 0) {return {...emptyInvoice}}
    const {id, accountid, paymentrequest, paymenthash, satoshi, paid, preimage, createddate, expirydate, paiddate, comments} = result[0];

    // Update the balance for the invoice's account
    await _getBalance(Number(accountid));

    return {
        paymentRequest: paymentrequest,
        paymentHash: paymenthash,
        satoshi: Number(satoshi),
        isPaid: Boolean(paid),
        preimage: preimage,
        createdDate: new Date(createddate),
        expiryDate: new Date(expirydate),
        paidDate: new Date(paiddate),
        description: comments,
        transactionid: Number(id),
        accountid: Number(accountid)
    }
}

const getInvoice = async (tenant: string, payment_hash: string) : Promise<Invoice> => {
    if (!isModuleEnabled("payments", tenant)) {
        return {...emptyInvoice};
    }
    return _getInvoice(payment_hash);
}

const _getTransaction = async (transactionid: string) : Promise<Transaction> => {

    if (!transactionid || transactionid == "0")   return {...emptyTransaction};

    const result = await dbMultiSelect(["id", "type", "accountid", "paymentrequest", "paymenthash", "satoshi", "paid", "preimage", "createddate", "expirydate", "paiddate", "comments"],
                                                            "transactions",
                                                            "id = ?",
                                                            [transactionid], true);

    if (result.length == 0) {return {...emptyTransaction}}
    const {id, type, accountid, paymentrequest, paymenthash, satoshi, paid, preimage, createddate, expirydate, paiddate, comments} = result[0];
    const transaction: Transaction = {
        transactionid: Number(id),
        type: type,
        accountid: Number(accountid),
        paymentRequest: paymentrequest,
        paymentHash: paymenthash || "",
        satoshi: Number(satoshi),
        isPaid: Boolean(paid),
        preimage: preimage,
        createdDate: createddate,
        expiryDate: expirydate,
        paidDate: paiddate,
        comments: comments
    }

    // Update the balance for the transaction account
    await _getBalance(transaction.accountid);

    return transaction;
}

const formatAccountNumber = (registeredid: number): number => {
    let numStr = registeredid.toString();
    while (numStr.length < 6) {
        numStr = '0' + numStr;
    }
    const prefix = accounts[1].accountid.toString();
    return Number(prefix + numStr);
}

/**
 * Collects a paid invoice. Safe to call more than once for the same one.
 *
 * @param collectFromExpenses - The server pays it instead of the user.
 */
const collectInvoice = async (tenant: string, invoice: Invoice, collectFromExpenses = false): Promise<boolean> => {
    if (!isModuleEnabled("payments", tenant)) {
        return false;
    }
    return await _settle(invoice.transactionid, collectFromExpenses ? "expenses" : "payment", invoice.paidDate, invoice.preimage);
}

/** What the longest username of a domain costs, while it charges for them. */
const _minSatoshi = (tenant: string): number => Number(getConfig(tenant, ["payments", "satoshi", "registerMinSatoshi"])) || 1;

const _calculateSatoshi = (mode: "normal" | "reversed", size: number, minSize : number, maxSize : number, maxSatoshi: number, minSatoshi = 1): number => {
    
    if (size == null || minSize == null || maxSize == null || maxSatoshi == null || maxSatoshi <= 0) return 0;

    if (mode === "normal") {
      if (size <= minSize) return 0;
      if (size >= maxSize) return maxSatoshi;
      const m = maxSatoshi / (maxSize - minSize);
      const b = -m * minSize;
      return Math.round(m * size + b);
    } 
    else if (mode === "reversed") {
      if (size <= minSize) return maxSatoshi;
      const lowest = Math.max(1, Math.min(minSatoshi, maxSatoshi));
      if (size >= maxSize) return lowest;
      const m = (lowest - maxSatoshi) / (maxSize - minSize);
      const b = maxSatoshi - m * minSize;
      const satoshi = Math.round(m * size + b);
      return satoshi < lowest ? lowest : satoshi ? satoshi : 0;
    }
  
    return 0;
};

const calculateSatoshi = (tenant: string, mode: "normal" | "reversed", size: number, minSize : number, maxSize : number, maxSatoshi: number): number => {
    if (!isModuleEnabled("payments", tenant)) {
        return 0;
    }
    return _calculateSatoshi(mode, size, minSize, maxSize, maxSatoshi, _minSatoshi(tenant));
}

const getUnpaidTransactionsBalance = async () : Promise<string> => {
    return await dbSelect("SELECT SUM(satoshi) as 'balance' FROM transactions WHERE paid = 0 AND type <> ?", "balance", [DEPOSIT]) as string || "0";
}

const _payInvoiceFromExpenses = async (transactionid: string) : Promise<boolean> => {

    if (!transactionid || transactionid == "0")  return false;

    const transaction = await _getTransaction(transactionid);
    if (transaction.paymentHash == "") {
        logger.error(`payInvoiceFromExpenses - No payment hash found for transaction: ${transactionid}`);
        return false;
    }

    // The expenses account is debited instead of the main wallet.
    return await _settle(transaction.transactionid, "expenses");
}

const payInvoiceFromExpenses = async (tenant: string, transactionid: string) : Promise<boolean> => {
    if (!isModuleEnabled("payments", tenant)) {
        return false;
    }
    return _payInvoiceFromExpenses(transactionid);
}

const _isInvoicePaid = async (paymentHash: string) : Promise<InvoiceStatus> => {

    if (!paymentHash) {
        logger.error(`isInvoicePaid - No payment hash provided`);
        return {status: "unknown", paiddate: "", preimage: ""};
    }

    const lnbits = getConfig(null, ["payments", "paymentProvider"]) == 'lnbits';
    return await _askWallet<InvoiceStatus>(() => lnbits ? isInvoicePaidLNbits(paymentHash) : isInvoicePaidNwc(paymentHash), answer => answer.status == "unknown", {status: "unknown", paiddate: "", preimage: ""});

}

const isInvoicePaid = async (tenant: string, paymentHash: string) : Promise<InvoiceStatus> => {
    if (!isModuleEnabled("payments", tenant)) {
        return {status: "unknown", paiddate: "", preimage: ""};
    }
    return _isInvoicePaid(paymentHash);
}

const isPaymentsActive = (): boolean => isModuleEnabled("payments", "") || getTenants().some(tenant => isModuleEnabled("payments", tenant.domain));

const DAY_MS = 24 * 60 * 60 * 1000;
let oldInvoicesAt = 0;

// Check periodically for pending invoices and update the balance
const processPendingInvoices = async () => {

    try {
        if (isPaymentsActive()) {
            // The newest first, somebody may be waiting. One nobody paid in a day is asked for once a day.
            const now = Date.now();
            const withOld = now - oldInvoicesAt > DAY_MS;
            if (withOld) oldInvoicesAt = now;
            const pendingInvoices = (await getPendingInvoices()).filter(invoice => invoice.paymentHash && (withOld || !(new Date(invoice.expiryDate || 0).getTime() < now - DAY_MS))).sort((a, b) => b.transactionid - a.transactionid);
            logger.debug(`processPendingInvoices - Processing pending invoices: ${pendingInvoices.length}`);
            for (const invoice of pendingInvoices) {
                await new Promise(resolve => setTimeout(resolve, 300));
                const paidInfo = await _isInvoicePaid(invoice.paymentHash);
                if (paidInfo.status == "paid") await _settle(invoice.transactionid, "payment", paidInfo.paiddate, paidInfo.preimage);
            }
        }
    } catch (error) {
        logger.error(`processPendingInvoices - Error: ${error}`);
    }
    setTimeout(processPendingInvoices, (getConfig(null, ["payments", "invoicePaidInterval"]) || 60) * 1000);
};

processPendingInvoices();

// Invoices nobody with an account asked for, for an upload that never came or for a deposit: a day old, expired and never paid.
// Not the one of a file that is still here: without it the file would be free.
const cleanTransactions = async () => {

    try {
        if (isPaymentsActive()) {
            const result = await dbMultiSelect(["id"], "transactions", "NOT EXISTS (SELECT 1 FROM mediafiles WHERE mediafiles.id = CAST(SUBSTRING_INDEX(transactions.comments, ':', -1) AS UNSIGNED) AND mediafiles.transactionid = transactions.id AND mediafiles.active = '1') AND (accountid = ? OR type = ? OR comments LIKE 'Quote for: %' OR comments = 'Invoice for: mediafiles:' OR (comments LIKE 'Invoice for: registered:%' AND NOT EXISTS (SELECT 1 FROM registered WHERE registered.id = CAST(SUBSTRING_INDEX(transactions.comments, ':', -1) AS UNSIGNED) AND registered.transactionid = transactions.id))) AND paid = 0 AND createddate < NOW() - INTERVAL 24 HOUR", ["1100000000", DEPOSIT], false);
            let cleaned = 0;
            for (const transaction of result) {
                if (await releaseTransaction(Number(transaction.id)) == "gone") cleaned++;
            }
            if (cleaned > 0) logger.info(`cleanTransactions - Cleaned ${cleaned} unpaid transactions (24 hours)`);
        }
    } catch (error) {
        logger.error(`cleanTransactions - Error: ${error}`);
    }
    setTimeout(cleanTransactions, (getConfig(null, ["payments", "invoicePaidInterval"]) || 60) * 1000);
}
cleanTransactions();

const _updateAccountId = async (pubkey : string, transaction_id : number) : Promise<boolean> => {

    if (!pubkey || pubkey == "" || !transaction_id || transaction_id == 0) return false;

    const registeredId = await dbMultiSelect(["id"], "registered", "hex = ?", [pubkey], true);
    if (!registeredId || registeredId.length === 0 || !registeredId[0].id) return false;

    const accountId = await formatAccountNumber(registeredId[0].id);
    if (accountId === 1100000000)  return false;

    const updateTransactions = await dbUpdate("transactions", {"accountid" : accountId}, ["id", "accountid"], [transaction_id, "1100000000"]);
    if (!updateTransactions) return false;

    const updateLedger = await dbUpdate("ledger", {"accountid" : accountId}, ["transactionid", "accountid"], [transaction_id, "1100000000"]);
    if (!updateLedger) return false;

    logger.debug(`updateAccountId - Updated transaction accountid: ${transaction_id} to: ${accountId}`);

    return true;
}

const updateAccountId = async (tenant: string, pubkey : string, transaction_id : number) : Promise<boolean> => {
    if (!isModuleEnabled("payments", tenant)) {
        return false;
    }
    return _updateAccountId(pubkey, transaction_id);
}

export {    checkTransaction, 
            quoteTransaction,
            claimTransaction,
            claimPaidQuote,
            returnToQuote,
            getUnpaidInvoices,
            getSpendableBalance,
            getKeyBalance,
            priceUpload,
            requestInvoice,
            addBalance, 
            payFromBalance,
            getBalance, 
            payInvoiceFromExpenses,
            collectInvoice,
            formatAccountNumber, 
            getUnpaidTransactionsBalance, 
            getInvoice,
            isInvoicePaid,
            calculateSatoshi,
            updateAccountId,
            releaseTransaction,
            leaveTransaction
        }