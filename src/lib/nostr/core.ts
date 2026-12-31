import { bytesToHex } from '@noble/hashes/utils'
import { logger } from "../logger.js"
import { Event, generateSecretKey, getEventHash, getPublicKey, verifyEvent } from "nostr-tools";
import { NostrEvent } from "nostr-tools"
import {SimplePool, useWebSocketImplementation } from "nostr-tools/pool"
import { initNostrWasm } from "nostr-wasm";
import type { Filter } from "nostr-tools";
import WebSocket from 'ws'
import { ResultMessagev2 } from '../../interfaces/server.js';
import { isPublicUrl } from "../security/urls.js";
import { isOwnHost } from "../config/core.js";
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
// The relays of a link to ask, besides ours.
const MAX_LINK_RELAYS = 3
const FIND_MAX_MS = 3000

// The C library of Bitcoin compiled for any system, seven times faster than the JavaScript one.
let fastVerify: ((event: Event) => void) | null = null
const signaturesReady: Promise<boolean> = initNostrWasm().then(wasm => {
	fastVerify = event => wasm.verifyEvent(event)
	return true
}).catch(error => {
	logger.warn(`core - Signatures are checked in JavaScript, slower: ${error}`)
	return false
})

// The fast one reads anything that is not hex as a zero, so what is written wrong never gets to it.
const isHex = (text: unknown, length: number): boolean => typeof text == "string" && text.length == length && /^[0-9a-f]+$/.test(text)

/**
 * Whether the id and the signature of an event are right.
 * What the fast one refuses is checked again by the other, that has the last word.
 */
const isSignatureValid = (event: Event): boolean => {
	if (fastVerify && isHex(event.id, 64) && isHex(event.pubkey, 64) && isHex(event.sig, 128)) {
		try {
			fastVerify(event)
			return true
		} catch { /* the other one says */ }
	}
	return verifyEvent(event)
}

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
 * Looks for an event on other relays: the ones its link names and a few large ones, never this
 * server's. An id is answered by the first that has it, an address by the newest of all.
 * @param filter - Of one event, by id or by kind, author and d tag.
 * @param hints - Relays the link says it is on.
 * @returns The event with its signature checked, or null.
 */
const findEvent = async (filter: Filter, hints: string[] = []): Promise<Event | null> => {
	const others = (urls: string[]): string[] => urls.filter(url => !isOwnHost(new URL(url).hostname))
	const targets = [...new Set([...others(await publicRelays(hints)).slice(0, MAX_LINK_RELAYS), ...others(relays)])]
	if (targets.length == 0) return null
	return new Promise(resolve => {
		let best: Event | null = null
		let done = false
		const finish = (): void => {
			if (done) return
			done = true
			clearTimeout(timer)
			resolve(best)
			queueMicrotask(() => sub.close())
		}
		const timer = setTimeout(finish, FIND_MAX_MS)
		const sub = relaysPool.subscribeMany(targets, { ...filter, limit: 1 }, {
			maxWait: FIND_MAX_MS,
			onevent: event => {
				if (!best || event.created_at > best.created_at) best = event
				if (filter.ids) finish()
			},
			oneose: finish,
			onclose: finish,
		})
	})
}

/**
 * What other relays have for some filters: the ones a note names and a few large ones, never this server's.
 * @returns The events with their signature checked, without repeating any.
 */
const findEvents = async (filters: Filter[], hints: string[] = []): Promise<Event[]> => {
	const others = (urls: string[]): string[] => urls.filter(url => !isOwnHost(new URL(url).hostname))
	const targets = [...new Set([...others(await publicRelays(hints)).slice(0, MAX_LINK_RELAYS), ...others(relays)])]
	if (targets.length == 0) return []
	const found = await Promise.all(filters.map(filter => relaysPool.querySync(targets, filter, { maxWait: FIND_MAX_MS })))
	return [...new Map(found.flat().map(event => [event.id, event])).values()]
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
		const IsEventValid = isSignatureValid(event);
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
export {publishEventTo, publicRelays, getOwnRelays, findEvent, findEvents, isEventValid, isSignatureValid, signaturesReady, isEventTimestampValid, createkeyPair, getPubkeyFromSecret, relays, relaysPool}