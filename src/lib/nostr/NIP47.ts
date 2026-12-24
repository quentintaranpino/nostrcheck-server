// https://github.com/getAlby/js-sdk
// https://github.com/getAlby/js-lightning-tools
// https://github.com/getAlby/js-sdk/tree/master/examples/nwc
// https://github.com/nostr-protocol/nips/blob/master/47.md

import { emptyInvoice, Invoice, InvoiceStatus } from "../../interfaces/payments.js";
import { logger } from "../logger.js";
import WebSocket from 'ws'
import { execWithTimeout } from "../utils.js";
import { getConfig } from "../config/core.js";
global.WebSocket = WebSocket as any;
import { NWCClient } from "@getalby/sdk/nwc";

// Lazy NWC client
let nwc: NWCClient | null = null;
let nwcUrl: string | null = null;

function getNwc(): NWCClient | null {
    const url = getConfig(null, ["payments", "paymentProviders", "nwc", "url"]);
    if (!url) return null;

    // recreate client if url changed
    if (!nwc || nwcUrl !== url) {
        nwc = new NWCClient({ nostrWalletConnectUrl: url });
        nwcUrl = url;
    }
    return nwc;
}

const generateNwcInvoice = async (LNAddress: string, amount:number) : Promise<Invoice> => {

    if (LNAddress == "" || amount == 0) return emptyInvoice;

    const nwcClient = getNwc();
    if (!nwcClient) return emptyInvoice;

    // NWC roundtrips a relay → wallet → relay; under congestion 2s isn't
    // enough and the user is told the invoice failed when really we just
    // gave up too soon. Give it 8s and one retry on timeout.
    const TIMEOUT_MS = 8000;
    const MAX_ATTEMPTS = 2;

    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
            const response = await execWithTimeout(
                nwcClient.makeInvoice({ amount: amount * 1000, description: "" }),
                TIMEOUT_MS,
            );

            if (!response || response.invoice == "") {
                logger.error(`generateNwcInvoice - Empty response for LNAddress: ${LNAddress} amount: ${amount} (attempt ${attempt}/${MAX_ATTEMPTS})`);
                continue;
            }

            // Dates as dates: as UTC text the database took them for local time, and
            // east of Greenwich an invoice was born expired.
            return {paymentRequest: response.invoice,
                    paymentHash: response.payment_hash,
                    satoshi: amount, // response.amount is in millisats
                    isPaid: false,
                    preimage: "",
                    createdDate: new Date(response.created_at * 1000),
                    expiryDate: new Date(response.expires_at * 1000),
                    paidDate: "",
                    description: response.description,
                    transactionid: 0,
                    accountid: 0};

        } catch (e) {
            lastErr = e;
            const msg = (e as any)?.message || String(e);
            const transient = /timeout|relay/i.test(msg);
            logger.warn(`generateNwcInvoice - Attempt ${attempt}/${MAX_ATTEMPTS} failed for ${LNAddress} amount ${amount}: ${msg}`);
            if (!transient) break;
        }
    }

    logger.error(`generateNwcInvoice - Giving up for LNAddress: ${LNAddress} amount: ${amount} after ${MAX_ATTEMPTS} attempts; last error: ${lastErr}`);
    return emptyInvoice;

}

const isInvoicePaidNwc = async (paymentHash: string): Promise<InvoiceStatus> => {

    const unknown: InvoiceStatus = { status: "unknown", paiddate: "", preimage: "" };
    if (paymentHash === "") return unknown;

    for (let retries = 2; retries >= 0; retries--) {
        try {

            const nwcClient = getNwc();
            if (!nwcClient) return unknown;

            const invoice = await nwcClient.lookupInvoice({ payment_hash: paymentHash });
            if (!invoice) return unknown;
            // Some wallets give the preimage of an invoice that isn't paid.
            if (invoice.settled_at || invoice.state == "settled") {
                const preimage = invoice.preimage && invoice.preimage !== "null" ? invoice.preimage : "";
                return { status: "paid", paiddate: invoice.settled_at ? invoice.settled_at.toString() : "", preimage };
            }
            return { status: "unpaid", paiddate: "", preimage: "" };
        } catch (e: any) {
            // The wallet doesn't have it, so nobody paid it there.
            if (e?.code == "NOT_FOUND") return { status: "unpaid", paiddate: "", preimage: "" };
            const message = e?.message || String(e);
            if (!message.includes("timeout") && !message.includes("relay connection closed")) {
                logger.error(`isInvoicePaidNwc - Error checking nwc invoice status for paymentHash: ${paymentHash}`, message);
                return unknown;
            }
            logger.debug(`isInvoicePaidNwc - Error checking nwc invoice status for paymentHash: ${paymentHash}, retries left: ${retries}`, message);
        }
    }
    logger.debug(`isInvoicePaidNwc - Failed to check nwc invoice status for paymentHash: ${paymentHash}`);
    return unknown;

};

export { isInvoicePaidNwc, generateNwcInvoice };