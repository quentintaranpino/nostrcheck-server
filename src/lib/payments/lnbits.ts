import bolt11 from 'bolt11';
import { emptyInvoice, Invoice, InvoiceStatus } from "../../interfaces/payments.js";
import { logger } from "../logger.js";
import { getNewDate } from "../utils.js";
import { getConfig } from "../config/core.js";

const generateLNBitsInvoice = async (amount: number, memo: string, seconds: number) : Promise<Invoice> => {

    if (amount == 0) return emptyInvoice
    
    try{
        const response = await fetch(getConfig(null , ["payments", "paymentProviders", "lnbits", "nodeUrl"]) + '/api/v1/payments', {
            method: 'POST',
            signal: AbortSignal.timeout(10000),
            headers: {
                'X-Api-Key': getConfig(null, ["payments", "paymentProviders", "lnbits", "readKey"]),
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                out: false,
                amount: amount,
                memo: memo,
                expiry: seconds
            })
        });

        const data = await response.json();
        if (!data?.payment_request || !data.payment_hash) return emptyInvoice

        const decoded = bolt11.decode(data.payment_request);
        if (!decoded) return emptyInvoice;

        return {
            paymentRequest: data.payment_request,
            paymentHash: data.payment_hash,
            satoshi: decoded.satoshis? decoded.satoshis : 0,
            isPaid: false,
            preimage: "",
            createdDate: decoded.timestampString? new Date(decoded.timestampString) : getNewDate(),
            expiryDate: decoded.timeExpireDateString? new Date(decoded.timeExpireDateString) : getNewDate(),
            paidDate: null,
            description: memo,
            transactionid: 0,
            accountid: 0
        }

    }catch(e){
        logger.error(`generateLNBitsInvoice - Error generating LNBits invoice with error ${e}`);
        return emptyInvoice;
    }

}

const isInvoicePaidLNbits = async (paymentHash: string) : Promise<InvoiceStatus> => {

    const unknown: InvoiceStatus = {status: "unknown", paiddate: "", preimage: ""};
    if (paymentHash == "") return unknown;

    try{
        const response = await fetch(getConfig(null, ["payments", "paymentProviders", "lnbits", "nodeUrl"]) + "/api/v1/payments/" + paymentHash, {
            method: 'GET',
            signal: AbortSignal.timeout(5000),
            headers: {
                'X-Api-Key': getConfig(null, ["payments", "paymentProviders", "lnbits", "readKey"]),
            }
        });

        // LNbits doesn't have it, so nobody paid it there.
        if (response.status == 404) return {status: "unpaid", paiddate: "", preimage: ""};
        if (!response.ok) {
            logger.warn(`isInvoicePaidLNbits - LNbits answered ${response.status}`);
            return unknown;
        }

        const data = await response.json();

        // LNbits doesn't give the date, the payment gets the one it is collected on.
        if (data.paid && data.paid != "null") return {status: "paid", paiddate: "", preimage: data.preimage || ""};
        return data.paid === false ? {status: "unpaid", paiddate: "", preimage: ""} : unknown;

    }catch(e){
        logger.error(`isInvoicePaidLNbits - Error checking LNbits invoice status with error ${e}`);
        return unknown;
    }
}

export { generateLNBitsInvoice, isInvoicePaidLNbits };