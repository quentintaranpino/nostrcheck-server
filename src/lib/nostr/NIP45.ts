// https://github.com/nostr-protocol/nips/blob/master/45.md
//
// COUNT without the REQ limit, plus HyperLogLog registers where NIP-45
// defines them, so clients can merge counts across relays.

import { Filter } from "nostr-tools";

import { ExtendedWebSocket } from "../../interfaces/relay.js";
import { socketSafeSend } from "../relay/core.js";
import { createSlots } from "../utils.js";
import { logger } from "../logger.js";
import { collectRecords } from "../relay/records.js";
import { isServingFromStore } from "../relay/store/shadow.js";

const COUNT_MAX_RECORDS = 100000;
const COUNT_WAIT_MS = 3000;
// Direct messages and gift wraps, left out of the record sets (see collectRecords).
const PRIVATE_KINDS = [4, 14, 1059];
const countSlots = createSlots(4);

// HyperLogLog, following the reference implementation (go-nostr nip45): registers for
// follower (#p kind 3), reaction (#e kind 7) and comment (#E kind 1111) counts.
const HLL_REGISTERS = 256;
const HLL_FILTERS: { tag: string, kind: number }[] = [
	{ tag: "#p", kind: 3 },
	{ tag: "#e", kind: 7 },
	{ tag: "#E", kind: 1111 },
];
const HEX64 = /^[a-f0-9]{64}$/;

/**
 * HLL offset for a filter (8-23), or -1 when NIP-45 defines no HLL for it.
 * @param filter - The COUNT filter.
 * @returns The byte offset into the event pubkey, or -1.
 */
const getHllOffset = (filter: Filter): number => {
	const f = filter as Record<string, unknown>;
	if (f.ids || f.since != undefined || f.until != undefined || f.authors || f.search) return -1;
	if (!Array.isArray(filter.kinds) || filter.kinds.length != 1) return -1;
	const tagKeys = Object.keys(f).filter(key => key.startsWith("#"));
	if (tagKeys.length != 1) return -1;
	const rule = HLL_FILTERS.find(r => r.tag == tagKeys[0] && r.kind == filter.kinds![0]);
	const values = f[tagKeys[0]] as string[];
	if (!rule || !Array.isArray(values) || values.length != 1 || !HEX64.test(values[0])) return -1;
	return parseInt(values[0][32], 16) + 8;
};

/**
 * HyperLogLog registers of a set of pubkeys, as the 512-char hex NIP-45 sends.
 * @param pubkeys - Hex pubkeys of the counted events.
 * @param offset - From getHllOffset.
 * @returns The registers in hex.
 */
const buildHll = (pubkeys: Iterable<string>, offset: number): string => {
	const registers = new Uint8Array(HLL_REGISTERS);
	for (const pubkey of pubkeys) {
		if (!HEX64.test(pubkey)) continue;
		const window = Buffer.from(pubkey.slice(offset * 2, offset * 2 + 16), "hex");
		const index = window[0];
		// Leading zero bits over the next 7 bytes (56 bits), MSB first, plus one.
		let zeros = 0;
		for (let i = 1; i < 8; i++) {
			const byte = window[i];
			if (byte == 0) { zeros += 8; continue; }
			zeros += Math.clz32(byte) - 24;
			break;
		}
		const value = zeros + 1;
		if (value > registers[index]) registers[index] = value;
	}
	return Buffer.from(registers).toString("hex");
};

/**
 * Answers a COUNT exactly (up to COUNT_MAX_RECORDS) with an HLL when the filter allows one.
 * Returns false when it can't (broad filter, relay busy) so the caller falls back to the
 * in-memory count.
 * @param socket - The client connection.
 * @param subId - The COUNT query id.
 * @param filters - The client filters (already validated).
 * @returns True when the COUNT was answered here.
 */
const handleCount = async (socket: ExtendedWebSocket, subId: string, filters: Filter[]): Promise<boolean> => {

	// Filters without tags are answered from the memory index; without authors or ids that is
	// a full walk of the index, which the in-memory count already does more cheaply.
	const selective = filters.every(f => (f.ids && f.ids.length > 0) || (f.authors && f.authors.length > 0) || Object.keys(f).some(key => key.startsWith("#")));
	if (!selective && !isServingFromStore()) return false;

	// Asked for by name: only the caller knows which ones this client may read. A client that
	// has not authenticated never gets here with them.
	if (filters.some(f => f.kinds?.some(kind => PRIVATE_KINDS.includes(kind)))) return false;

	if (!await countSlots.acquire(COUNT_WAIT_MS)) return false;
	const pubkeys = new Map<string, string>();
	let approximate = false;
	let tooMany = false;
	try {
		for (const filter of filters) {
			const collected = await collectRecords(socket, filter, COUNT_MAX_RECORDS);
			if ("error" in collected) {
				if (!collected.tooBig && !collected.partial) return false;
				if (collected.partial?.length == 0) {
					await socketSafeSend(socket, ["CLOSED", subId, collected.error]);
					return true;
				}
				approximate = true;
				if (collected.tooBig) tooMany = true;
				for (const record of collected.partial ?? []) pubkeys.set(record.id, record.pubkey);
				break;
			}
			for (const record of collected.records) pubkeys.set(record.id, record.pubkey);
		}
	} catch (error) {
		logger.error(`handleCount - Error counting events: ${error}`);
		return false;
	} finally {
		countSlots.release();
	}

	const result: { count: number, approximate?: boolean, hll?: string } = { count: tooMany ? Math.max(COUNT_MAX_RECORDS, pubkeys.size) : pubkeys.size };
	if (approximate) result.approximate = true;
	const offset = filters.length == 1 && !approximate ? getHllOffset(filters[0]) : -1;
	if (offset >= 0) result.hll = buildHll(pubkeys.values(), offset);

	await socketSafeSend(socket, ["COUNT", subId, result]);
	return true;
};

export { handleCount };
