import { Request, Response } from "express";

import { logger } from "../lib/logger.js";
import { ResultMessagev2 } from "../interfaces/server.js";
import { parseAuthHeader} from "../lib/authorization.js";
import { payInvoiceFromExpenses, addBalance, getBalance, formatAccountNumber, getInvoice, collectInvoice } from "../lib/payments/core.js";
import { dbMultiSelect } from "../lib/database/core.js";
import { isInvoicePaid } from "../lib/payments/core.js";
import { invoiceReturnMessage } from "../interfaces/payments.js";
import { setAuthCookie } from "../lib/frontend.js";
import { isIpAllowed } from "../lib/security/ips.js";
import { isModuleEnabled } from "../lib/config/core.js";
import { logAuditEvent } from "../lib/audit/core.js";

/**
 * Pays an item from the expenses account.
 * 
 * @param req - The request object.
 * @param res - The response object.
 * @returns A promise that resolves to the response object.
 */
const payTransaction = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.debug(`payTransaction - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

    // Check if current module is enabled
    if (!isModuleEnabled("payments", req.hostname)) {
        logger.info(`payTransaction - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    logger.info(`payTransaction - Request from:`, req.hostname, "|", reqInfo.ip);
    res.setHeader('Content-Type', 'application/json');

     // Check if authorization header is valid
    const EventHeader = await parseAuthHeader(req, "payItem", true, true, true);
    if (EventHeader.status !== "success") {return res.status(401).send({"status": EventHeader.status, "message" : EventHeader.message});}
    setAuthCookie(res, EventHeader.authkey);

    // Check if the request has the required parameters
    if (req.body.transactionid === undefined || req.body.transactionid === null) {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invalid parameters"
            };
        logger.debug(`payTransaction - Invalid parameters | ${reqInfo.ip}`);
        return res.status(400).send(result);
    }

    const payTransaction = await payInvoiceFromExpenses(req.hostname, req.body.transactionid)
    if (payTransaction) {
        const result : ResultMessagev2 = {
            status: "success",
            message: 1,
            };
        await logAuditEvent({ eventtype: "invoice_marked_paid", origintable: "transactions", originid: String(req.body.transactionid), actor: EventHeader.pubkey, source: "admin", tenant: req.hostname, ip: reqInfo.ip, notify: false });
        logger.info(`payTransaction - Paid for intem successfully: ${req.body.transactionid} | ${reqInfo.ip}`);
        return res.status(200).send(result);
    }
    logger.error(`payTransaction - Failed to pay item | ${reqInfo.ip}`);
    return res.status(500).send({"status": "error", "message": "Failed to pay item"});
}

const addBalanceUser = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.debug(`addBalanceUser - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

    // Check if current module is enabled
    if (!isModuleEnabled("payments", req.hostname)) {
        logger.info(`addBalanceUser - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    logger.info(`addBalanceUser - Request from:`, req.hostname, "|", reqInfo.ip);
    res.setHeader('Content-Type', 'application/json');

    // Check if authorization header is valid
    const EventHeader = await parseAuthHeader(req, "addBalance", true, true, true);
    if (EventHeader.status !== "success") {return res.status(401).send({"status": EventHeader.status, "message" : EventHeader.message});}
    setAuthCookie(res, EventHeader.authkey);

    // Check if the request has the required parameters
    if (req.body.id === undefined || req.body.id === null || req.body.amount === undefined || req.body.amount === null) {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invalid parameters"
            };
        logger.debug(`addBalanceUser - Invalid parameters | ${reqInfo.ip}`);
        return res.status(400).send(result);
    }

    const accountid = formatAccountNumber(req.body.id)
    const balance = await addBalance(req.hostname, accountid, req.body.amount)
    if (balance) {
        const userBalance = await getBalance(req.hostname, accountid);
        await logAuditEvent({ eventtype: "balance_added", origintable: "registered", originid: String(req.body.id), actor: EventHeader.pubkey, source: "admin", tenant: req.hostname, ip: reqInfo.ip, previous_value: String(userBalance - Number(req.body.amount)), new_value: String(userBalance), notify: false });

        const result : ResultMessagev2 = {
            status: "success",
            message: userBalance.toString(),
            };
        logger.info(`addBalanceUser - Added balance to user ${accountid} successfully | ${reqInfo.ip}`);
        return res.status(200).send(result);
    }
    logger.error(`addBalanceUser - Failed to add balance | ${reqInfo.ip}`);
    return res.status(500).send({"status": "error", "message": "The balance was not changed: it takes whole sats, and can't go below zero"});
}

const getInvoiceStatus = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.debug(`getInvoiceStatus - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

    logger.info(`getInvoiceStatus - Request from:`, req.hostname, "|", reqInfo.ip);
    res.setHeader('Content-Type', 'application/json');

    // Check if the request has the required parameters
    if (req.params.payreq === undefined || req.params.payreq === null) {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invalid parameters"
            };
        logger.debug(`getInvoiceStatus - Invalid parameters | ${reqInfo.ip}`);
        return res.status(400).send(result);
    }

    const payment_hash = await dbMultiSelect(["id", "paymenthash"], "transactions", "paymentrequest = ?", [req.params.payreq])

    // An address can be registered from the page of another domain, one that may not charge.
    const tenant = isModuleEnabled("payments", req.hostname) || payment_hash.length == 0 ? req.hostname
        : String((await dbMultiSelect(["domain"], "registered", "transactionid = ?", [payment_hash[0].id]))[0]?.domain || req.hostname);
    if (!isModuleEnabled("payments", tenant)) {
        logger.info(`getInvoiceStatus - Attempt to access a non-active module: payments | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }
    if (payment_hash.length == 0) {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invoice not found"
            };
        logger.debug(`getInvoiceStatus - Invoice not found | ${reqInfo.ip}`);
        return res.status(404).send(result);
    }

    const invoice = await getInvoice(tenant, payment_hash[0].paymenthash);
    if (invoice.isPaid == false) {
        const paidInfo = await isInvoicePaid(tenant, invoice.paymentHash);
        if (paidInfo.status == "paid") {
            invoice.paidDate = paidInfo.paiddate;
            invoice.preimage = paidInfo.preimage;
            invoice.isPaid = await collectInvoice(tenant, invoice);
        }
    }

    logger.info(`getInvoiceStatus - Invoice status sent successfully: ${invoice.paymentHash}, ispaid: ${invoice.isPaid} | ${reqInfo.ip}`);

    const result : invoiceReturnMessage = {
        status: "success",
        message: "Invoice status",
        invoice: invoice
        };

    return res.status(200).send(result);
}

const getBalanceUser = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.debug(`getBalanceUser - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

    // Check if current module is enabled
    if (!isModuleEnabled("payments", req.hostname)) {
        logger.info(`getBalanceUser - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }
    
    logger.info(`getBalanceUser - Request from:`, req.hostname, "|", reqInfo.ip);
    res.setHeader('Content-Type', 'application/json');

    // Check if authorization header is valid
    const EventHeader = await parseAuthHeader(req, "getBalance", false, true, true);
    if (EventHeader.status !== "success") {return res.status(401).send({"status": EventHeader.status, "message" : EventHeader.message});}
    setAuthCookie(res, EventHeader.authkey);

    const id = await dbMultiSelect(["id"], "registered", "hex = ?", [EventHeader.pubkey], false);

    if (id.length == 0) {
        const result : ResultMessagev2 = {
            status: "error",
            message: "User not found"
            };
        logger.debug(`getBalanceUser - User not found, pubkey: ${EventHeader.pubkey} | ${reqInfo.ip}`);
        return res.status(404).send(result);
    }

    let balance = 0;

    for (const e of id) {
        balance += await getBalance(req.hostname, formatAccountNumber(e.id));
    }

    const result : ResultMessagev2 = {
        status: "success",
        message: balance.toString(),
    };
    logger.info(`getBalanceUser - Balance sent successfully: ${balance}, pubkey: ${EventHeader.pubkey} | ${reqInfo.ip}`);
    return res.status(200).send(result);

}

export {
    payTransaction,
    addBalanceUser,
    getBalanceUser,
    getInvoiceStatus,
}