import { bytesToHex } from '@noble/hashes/utils'
import { logger } from "../logger.js"
import { Event, generateSecretKey, getEventHash, getPublicKey, verifyEvent } from "nostr-tools";
import { NostrEvent } from "nostr-tools"
import {SimplePool, useWebSocketImplementation } from "nostr-tools/pool"
import WebSocket from 'ws'
import { ResultMessagev2 } from '../../interfaces/server.js';
import { isPublicUrl } from "../security/urls.js";
useWebSocketImplementation(WebSocket)

const relays = [
	"wss://relay.nostrcheck.me",
	"wss://relay.damus.io",
	"wss://nos.lol",
	"wss://relay.primal.net",
	"wss://nostr.mom"
	]
// Only keeps profiles and relay lists: to look somebody up, never to publish.
const LISTS_RELAY = "wss://purplepag.es"
const MAX_OWN_RELAYS = 5
const PUBLISH_MAX_MS = 6000
// Once a relay has it, how long the rest get to answer.
const PUBLISH_MORE_MS = 1500
const relaysPool = new SimplePool()

/**
 * Generates a key pair consisting of a public key and a secret key.
 * @returns A promise that resolves to an object containing the public key and secret key.
 */
const createkeyPair = async () : Promise<{publicKey : string, secretKey : string}> => {
	const sk = generateSecretKey();
	const pk = getPublicKey(sk)
	logger.debug(`createkeyPair - Created key pair, public key: ${pk}`)
	return {publicKey : pk, secretKey : bytesToHex(sk)}
}

/**
 * Generates a public key from a secret key.
 * @param secretKey - The secret key to generate the public key from.
 * @returns A promise that resolves to the public key.
 */
const getPubkeyFromSecret = async (secretKey : string) : Promise<string> => {
	try{
		const sk = Uint8Array.from(Buffer.from(secretKey, 'hex'));
		return getPublicKey(sk)
	}catch (error) {
		logger.error(`getPubkeyFromSecret - Error generating public key from secret key: ${error}`)
		return ""
	}
}

type Delivery = { relay: string, ok: boolean };

/**
 * Publishes an event to the given relays and says which ones took it.
 * @returns One entry per relay, in the order given. A relay that didn't answer in time counts as no.
 */
const publishEventTo = async (event : NostrEvent, targetRelays: string[]): Promise<Delivery[]> => {
	const result: Delivery[] = targetRelays.map(relay => ({ relay, ok: false }))
	if (result.length == 0) return result
	await new Promise<void>(resolve => {
		let timer = setTimeout(resolve, PUBLISH_MAX_MS)
		let first = true
		const all = relaysPool.publish(targetRelays, event).map((sent, i) => sent.then(() => {
			result[i].ok = true
			if (!first) return
			first = false
			clearTimeout(timer)
			timer = setTimeout(resolve, PUBLISH_MORE_MS)
		}).catch(error => logger.debug(`publishEventTo - ${targetRelays[i]} didn't take ${event.id}: ${error}`)))
		Promise.all(all).then(() => { clearTimeout(timer); resolve() })
	})
	return result.map(item => ({ ...item }))
}

// The addresses somebody wrote on a list, only the ones out on the internet: the server connects to them.
const publicRelays = async (urls: string[]): Promise<string[]> => {
	const clean = new Set<string>()
	for (const url of urls) {
		try {
			const parsed = new URL(url.trim())
			if (parsed.protocol == "wss:" && parsed.username == "") clean.add(parsed.href.replace(/\/$/, ""))
		} catch { /* not an address */ }
	}
	const some = [...clean].slice(0, MAX_OWN_RELAYS)
	const open = await Promise.all(some.map(url => isPublicUrl(url.replace(/^wss:/, "https:"))))
	return some.filter((_, i) => open[i])
}

/**
 * Where a pubkey reads: its inbox for direct messages (kind 10050) and the relays it reads
 * from and writes to (kind 10002), up to five of each. Empty when it has none or the lookup fails.
 */
const getOwnRelays = async (pubkey: string): Promise<{ inbox: string[], read: string[], write: string[] }> => {
	try{
		const events = await relaysPool.querySync([...relays, LISTS_RELAY], { kinds: [10002, 10050], authors: [pubkey] }, { maxWait: 3000 })
		const newest = (kind: number): string[][] => events.filter(event => event.kind == kind).sort((a, b) => b.created_at - a.created_at)[0]?.tags || []
		const [inbox, read, write] = await Promise.all([
			publicRelays(newest(10050).filter(tag => tag[0] === "relay").map(tag => tag[1] || "")),
			publicRelays(newest(10002).filter(tag => tag[0] === "r" && tag[2] !== "write").map(tag => tag[1] || "")),
			publicRelays(newest(10002).filter(tag => tag[0] === "r" && tag[2] !== "read").map(tag => tag[1] || "")),
		])
		return { inbox, read, write }
	}catch (error) {
		logger.debug(`getOwnRelays - Error getting the relays of ${pubkey}: ${error}`)
		return { inbox: [], read: [], write: [] }
	}
}

/**
 * Verifies the integrity of an event.
 * @param event - The event to be verified.
 * @param created_at_lower_limit - The maximum number of seconds the event timestamp can be in the past. Optional
 * @param created_at_upper_limit - The maximum number of seconds the event timestamp can be in the future. Optional
 * @returns A promise that resolves to a result message indicating the status of the event verification.
 */
const isEventValid = async (event:Event, created_at_lower_limit = 60, created_at_upper_limit = 60): Promise<ResultMessagev2> => {
	
	try {

    	logger.debug(`isEventValid - Verifying event: ${event.id}`)

		const IsEventHashValid = await getEventHash(event);
		if (IsEventHashValid != event.id) {
            logger.debug(`isEventValid - Event hash is not valid: ${event.id}`);
			return {status: "error", message: "Event hash is not valid"};
		}
		const IsEventValid = await verifyEvent(event);
		if (!IsEventValid) {
            logger.debug(`isEventValid - Event signature is not valid: ${event.id}`);
			return {status: "error", message: "Event signature is not valid"};
		}

		const IsEventTimestampValid = await isEventTimestampValid(event, created_at_lower_limit, created_at_upper_limit);
		if (!IsEventTimestampValid) {
			logger.debug(`isEventValid - Event timestamp is not valid: ${event.id}`);
			return {status: "error", message: "Event timestamp is not valid"};
		}

		logger.debug(`isEventValid - Valid event: ${event.id}`);
		return {status: "success", message: "Valid event"};

	} catch (error) {
        logger.debug(`isEventValid - Malformed event: ${event.id}`);
        return {status: "error", message: "Malformed event"};
	}

};

/**
 * Verifies the timestamp of an event.
 * @param event - The event to be verified.
 * @param created_at_lower_limit - The maximum number of seconds the event timestamp can be in the past. Optional
 * @param created_at_upper_limit - The maximum number of seconds the event timestamp can be in the future. Optional
 * @returns A promise that resolves to a boolean indicating whether the event timestamp is valid.
 */
function isEventTimestampValid(event: Event, created_at_lower_limit = 60, created_at_upper_limit = 60): boolean {
	const nowSec = Math.floor(Date.now() / 1000);
	const diff = nowSec - event.created_at;
	if (diff > created_at_lower_limit) 	return false;
	if (diff < -created_at_upper_limit) return false;
	return true;
}

export type { Delivery }
export {publishEventTo, getOwnRelays, isEventValid, isEventTimestampValid, createkeyPair, getPubkeyFromSecret, relays, relaysPool}