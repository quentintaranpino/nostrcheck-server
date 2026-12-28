import { nip04, nip17, finalizeEvent, type NostrEvent } from "nostr-tools"
import { hexToBytes } from '@noble/hashes/utils'
import { logger } from "../logger.js";
import { type Delivery, getOwnRelays, publishEventTo, relays } from "./core.js";
import { NIP04_event } from "../../interfaces/nostr.js";
import { npubToHex } from "./NIP19.js";
import { getConfig } from "../config/core.js";

const took = (deliveries: Delivery[]): boolean => deliveries.some(item => item.ok)

/**
 * Sends a direct message and says which relays took it. NIP-17 to the inbox of who has one
 * (kind 10050). To the rest, or when no inbox relay takes it, both NIP-17 and NIP-04, as some
 * clients only show one of them, to the common relays and the ones they read from.
 *
 * @param message - The message to be sent.
 * @param sendToPubkey - The public key of the recipient.
 * @returns One entry per relay. Empty when it couldn't be sent at all.
 */
const deliverMessage = async (message: string, sendToPubkey : string, tenant: string) : Promise<Delivery[]> => {

    const sk : string = getConfig(tenant, ["server", "secretKey"]);
    if (sk == "" || sk == undefined) {
        logger.error(`deliverMessage - Error: No secret key found in config file`)
        return []
    }

    if (sendToPubkey && sendToPubkey.startsWith("npub")) {
        sendToPubkey = await npubToHex(sendToPubkey)
    }

    if (!message || !sendToPubkey || sendToPubkey.length != 64) {
        logger.warn(`deliverMessage - Error: Invalid message or public key`)
        return []
    }

    const own = await getOwnRelays(sendToPubkey)
    const wrap = (): NostrEvent => nip17.wrapEvent(hexToBytes(sk), { publicKey: sendToPubkey }, message)

    let tried: Delivery[] = []
    if (own.inbox.length > 0) {
        try {
            tried = await publishEventTo(wrap(), own.inbox)
            if (took(tried)) return tried
            logger.warn(`deliverMessage - No inbox relay of ${sendToPubkey} took the message, sending it to the common ones`)
        } catch (error) {
            logger.warn(`deliverMessage - NIP-17 failed for ${sendToPubkey}: ${error}`)
        }
    }

    const targets = [...new Set([...relays, ...own.read])]

    const modern = async (): Promise<Delivery[]> => publishEventTo(wrap(), targets)
    const old = async (): Promise<Delivery[]> => {
        const eventTemplate : NIP04_event= {
            kind: 4,
            created_at: Math.floor(Date.now() / 1000),
            tags: [["p", sendToPubkey]],
            content: await nip04.encrypt(sk, sendToPubkey, message),
        }
        return publishEventTo(finalizeEvent(eventTemplate, hexToBytes(sk)), targets)
    }

    const sent = await Promise.all([modern, old].map(send => send().catch(error => {
        logger.error(`deliverMessage - Error sending message: ${error}`)
        return [] as Delivery[]
    })))

    const common = targets.map(relay => ({ relay, ok: sent.some(list => list.some(item => item.relay == relay && item.ok)) }))
    if (!took(common)) logger.warn(`deliverMessage - No relay took the message for ${sendToPubkey}`)
    return [...tried.filter(item => !targets.includes(item.relay)), ...common]
}

/** The same, for who only wants to know whether it went out. */
const sendMessage = async (message: string, sendToPubkey : string, tenant: string) : Promise<boolean> =>
    took(await deliverMessage(message, sendToPubkey, tenant))

export { deliverMessage, sendMessage }
