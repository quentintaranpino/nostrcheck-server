import { logger } from "../logger.js";
import { getConfig, isModuleEnabled } from "../config/core.js";
import { dbMultiSelect, dbTransaction } from "../database/core.js";
import { addDeposit, DEPOSIT } from "./ledger.js";
import { acquireLock } from "../storage/locks.js";
import { formatAccountNumber, getKeyBalance, requestInvoice } from "./core.js";

// An invoice asked for again is the same one while it has this long left.
const REUSE_MS = 5 * 60 * 1000;
// Invoices one account can have waiting: each is asked to the wallet until it expires.
const MAX_OPEN = 5;
// Nothing is held for a deposit, and the ones left behind count until they end.
const DEPOSIT_SECONDS = 60 * 60;

interface DepositResult {
	code: number;
	message: string;
	amount: number;				// sats of the invoice, 0 when nothing is missing
	paymentRequest: string;
	paymentHash: string;
	expiresAt: number;			// unix seconds
}

const refuse = (code: number, message: string): DepositResult => ({ code, message, amount: 0, paymentRequest: "", paymentHash: "", expiresAt: 0 });

/** The most a key can hold, one for every domain. 0 when deposits are off. */
const maxBalance = (): number => Math.max(0, Math.trunc(Number(getConfig(null, ["payments", "satoshi", "balanceMaxSatoshi"])) || 0));

const areDepositsOpen = (tenant: string): boolean => isModuleEnabled("payments", tenant) && maxBalance() > 0;

/**
 * An invoice to add sats to the balance of a key. They are credited when it is
 * paid, once, by the same checks as any other invoice.
 *
 * @param amount - The sats to add, or with `cover` the sats to have: only what is missing is asked for.
 */
const createDeposit = async (tenant: string, pubkey: string, amount: number, cover: boolean): Promise<DepositResult> => {

	if (!areDepositsOpen(tenant)) return refuse(403, "Adding funds is not enabled on this server");
	if (!Number.isSafeInteger(amount) || amount <= 0) return refuse(400, "The amount must be a whole number of sats");

	const [address] = await dbMultiSelect(["id"], "registered", "hex = ? AND active = 1 ORDER BY id ASC", [pubkey], true);
	if (!address) return refuse(403, "Register an address to add funds");
	const accountid = formatAccountNumber(Number(address.id));

	// One at a time per key: asked for at once, none saw the others.
	const unlock = await acquireLock(`deposit:${pubkey}`);
	try {
	const balance = await getKeyBalance(tenant, pubkey);
	const missing = cover ? amount - balance : amount;
	if (missing <= 0) return refuse(200, "Your balance covers it");
	if (balance + missing > maxBalance()) {
		return refuse(400, `A balance can hold up to ${maxBalance().toLocaleString("en")} sats and yours has ${balance.toLocaleString("en")}`);
	}

	const open = (await dbMultiSelect(["paymentrequest", "paymenthash", "satoshi", "expirydate"], "transactions", "accountid = ? AND type = ? AND paid = 0", [accountid, DEPOSIT], false))
		.map(row => ({ paymentRequest: String(row.paymentrequest), paymentHash: String(row.paymenthash), satoshi: Number(row.satoshi), expires: new Date(row.expirydate).getTime() || 0 }))
		.filter(row => row.expires > Date.now());
	// The ones waiting can still be paid, all of them. Changing the amount leaves one behind, so
	// together they get as much room again as the balance.
	const waiting = open.reduce((sum, row) => sum + row.satoshi, 0);
	let invoice = open.find(row => row.satoshi == missing && row.expires - Date.now() > REUSE_MS);

	if (!invoice) {
		if (open.length >= MAX_OPEN || balance + waiting + missing > maxBalance() * 2) return refuse(429, "You have several invoices waiting. Pay one of them or try again later");
		const issued = await requestInvoice(missing, `deposit account: ${accountid} | ${pubkey}`, DEPOSIT_SECONDS, `Funds for your account on ${getConfig(null, ["server", "host"])}`);
		if (!issued) return refuse(503, "The Lightning wallet of this server is not answering, try again later");
		const transactionid = await dbTransaction(`deposit to ${accountid}`, conn => addDeposit(conn, accountid, missing, issued));
		if (!transactionid) return refuse(500, "The invoice could not be saved, try again");
		logger.info(`createDeposit - Invoice of ${missing} sats for account: ${accountid} transactionid: ${transactionid}`);
		invoice = { paymentRequest: issued.paymentRequest, paymentHash: issued.paymentHash, satoshi: missing, expires: new Date(issued.expiryDate).getTime() || 0 };
	}

	return { code: 200, message: "Invoice ready", amount: missing, paymentRequest: invoice.paymentRequest, paymentHash: invoice.paymentHash, expiresAt: Math.floor(invoice.expires / 1000) };
	} finally { unlock(); }
};

export { DepositResult, areDepositsOpen, createDeposit, maxBalance };
