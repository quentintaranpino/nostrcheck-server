// https://github.com/nostr-protocol/nips/blob/master/47.md

import { Event, Filter, finalizeEvent, getPublicKey } from "nostr-tools";
import { decrypt as nip04Decrypt, encrypt as nip04Encrypt } from "nostr-tools/nip04";
import { decrypt as nip44Decrypt, encrypt as nip44Encrypt, getConversationKey } from "nostr-tools/nip44";
import { SimplePool, useWebSocketImplementation } from "nostr-tools/pool";
import WebSocket from "ws";
import { emptyInvoice, Invoice, InvoiceStatus } from "../../interfaces/payments.js";
import { WalletConnection, WalletInvoice } from "../../interfaces/nostr.js";
import { getConfig } from "../config/core.js";
import { logger } from "../logger.js";

useWebSocketImplementation(WebSocket);

const INFO_TIMEOUT_MS = 4000;

const parseWalletUrl = (text: string): WalletConnection | null => {
    try {
        const url = new URL(text.trim().replace(/^nostr\+?walletconnect:(\/\/)?/i, "http://"));
        const relays = [...new Set(url.searchParams.getAll("relay").filter(relay => /^wss?:\/\/./i.test(relay)))];
        const secret = url.searchParams.get("secret") || "";
        if (!/^[0-9a-f]{64}$/i.test(url.hostname) || !/^[0-9a-f]{64}$/i.test(secret) || relays.length == 0) return null;
        return { wallet: url.hostname.toLowerCase(), relays, secret: Uint8Array.from(Buffer.from(secret, "hex")) };
    } catch {
        return null;
    }
}

let pool: SimplePool | null = null;
let connection: WalletConnection | null = null;
let connectionUrl = "";
let nip44: boolean | null = null;

const getConnection = (): WalletConnection | null => {
    const url = getConfig(null, ["payments", "paymentProviders", "nwc", "url"]) || "";
    if (url != connectionUrl) {
        pool?.destroy();
        pool = null;
        nip44 = null;
        connectionUrl = url;
        connection = url ? parseWalletUrl(url) : null;
        // Without the text: it carries the key of the connection.
        if (url && !connection) logger.error("getConnection - The wallet connection string is not valid");
    }
    return connection;
}

/** The first event that any of the relays has, without waiting for the slow ones. */
const firstEvent = (pool: SimplePool, relays: string[], filter: Filter, timeoutMs: number, listening?: (fail: (reason: string) => void) => void): Promise<Event> => new Promise((resolve, reject) => {
    const end = (work: () => void) => { clearTimeout(timer); subscription.close(); work(); };
    const fail = (reason: string) => end(() => reject(new Error(reason)));
    const timer = setTimeout(() => fail("The wallet didn't answer in time"), timeoutMs);
    const subscription = pool.subscribeMany(relays, filter, { onevent: event => end(() => resolve(event)) });
    listening?.(fail);
});

/** Whether the wallet reads NIP-44. Asked once, a wallet that says nothing gets NIP-04 as the NIP asks. */
const usesNip44 = async (pool: SimplePool, { wallet, relays }: WalletConnection): Promise<boolean> => {
    const info = await firstEvent(pool, relays, { kinds: [13194], authors: [wallet] }, INFO_TIMEOUT_MS);
    return (info.tags.find(tag => tag[0] == "encryption")?.[1] || "").split(/[ ,]+/).includes("nip44_v2");
}

/**
 * Sends an encrypted request to the wallet through all its relays and waits for the first answer.
 * It throws if the wallet doesn't answer in time or answers with an error, with its code.
 */
const askWallet = async (method: string, params: object, timeoutMs: number): Promise<WalletInvoice> => {

    const connection = getConnection();
    if (!connection) throw new Error("There is no wallet connection");
    const { wallet, relays, secret } = connection;
    const started = Date.now();
    const relaysPool = pool ??= new SimplePool({ enablePing: true });
    const modern = nip44 ??= await usesNip44(relaysPool, connection);

    const shared = getConversationKey(secret, wallet);
    const request = JSON.stringify({ method, params });
    const event = finalizeEvent({
        kind: 23194,
        created_at: Math.floor(Date.now() / 1000),
        tags: [["p", wallet], ["encryption", modern ? "nip44_v2" : "nip04"]],
        content: modern ? nip44Encrypt(request, shared) : await nip04Encrypt(secret, wallet, request),
    }, secret);

    const filter = { kinds: [23195], authors: [wallet], "#p": [getPublicKey(secret)], "#e": [event.id] };
    const answer = await firstEvent(relaysPool, relays, filter, Math.max(1000, timeoutMs - (Date.now() - started)), fail => {
        Promise.any(relaysPool.publish(relays, event)).catch(() => fail("No relay took the request"));
    });

    const { error, result } = JSON.parse(modern ? nip44Decrypt(answer.content, shared) : await nip04Decrypt(secret, wallet, answer.content));
    if (error) throw Object.assign(new Error(error.message || error.code), { code: error.code });
    if (!result) throw new Error("The wallet answered with nothing");
    return result;
}

const generateNwcInvoice = async (LNAddress: string, amount: number, seconds: number, description: string = "") : Promise<Invoice> => {

    if (LNAddress == "" || amount == 0) return emptyInvoice;

    // The way is long, to a relay, to the wallet and back: time enough and a second try.
    const MAX_ATTEMPTS = 2;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
            const response = await askWallet("make_invoice", { amount: amount * 1000, description, expiry: seconds }, 8000);
            if (!response.invoice || !response.payment_hash) throw new Error("The wallet gave no invoice");

            // Dates as dates: as UTC text the database took them for local time, and
            // east of Greenwich an invoice was born expired.
            return {paymentRequest: response.invoice,
                    paymentHash: response.payment_hash,
                    satoshi: amount, // response.amount is in millisats
                    isPaid: false,
                    preimage: "",
                    createdDate: response.created_at ? new Date(response.created_at * 1000) : new Date(),
                    // Without a date from the wallet, the time it was asked for.
                    expiryDate: new Date((response.expires_at || (response.created_at || Date.now() / 1000) + seconds) * 1000),
                    paidDate: "",
                    description: response.description || description,
                    transactionid: 0,
                    accountid: 0};

        } catch (e: any) {
            logger.error(`generateNwcInvoice - Attempt ${attempt}/${MAX_ATTEMPTS} failed for ${LNAddress} amount ${amount}: ${e?.message || e}`);
            // The wallet said no, it would say it again. Not if it only failed.
            if (e?.code && e.code != "INTERNAL") break;
        }
    }

    return emptyInvoice;

}

const isInvoicePaidNwc = async (paymentHash: string): Promise<InvoiceStatus> => {

    const unknown: InvoiceStatus = { status: "unknown", paiddate: "", preimage: "" };
    if (paymentHash === "" || !getConnection()) return unknown;

    try {
        const invoice = await askWallet("lookup_invoice", { payment_hash: paymentHash }, 5000);
        // Some wallets give the preimage of an invoice that isn't paid.
        if (invoice.settled_at || invoice.state == "settled") {
            const preimage = invoice.preimage && invoice.preimage !== "null" ? invoice.preimage : "";
            return { status: "paid", paiddate: invoice.settled_at ? invoice.settled_at.toString() : "", preimage };
        }
        return { status: "unpaid", paiddate: "", preimage: "" };
    } catch (e: any) {
        // The wallet doesn't have it, so nobody paid it there.
        if (e?.code == "NOT_FOUND") return { status: "unpaid", paiddate: "", preimage: "" };
        logger.warn(`isInvoicePaidNwc - The wallet did not say whether ${paymentHash} is paid: ${e?.message || e}`);
        return unknown;
    }

}

export { isInvoicePaidNwc, generateNwcInvoice, parseWalletUrl };
