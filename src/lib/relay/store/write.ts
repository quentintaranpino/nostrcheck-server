// Write path of the relay LMDB store. Every change is one LMDB transaction, so an event and
// all its index entries appear and disappear together. Child transactions, always: a plain
// transaction() of lmdb-js keeps what was written before the callback threw.
//
// No logger here (see env.ts): functions return a status and the caller logs it.

import { Event } from "nostr-tools";

import { MetadataEvent } from "../../../interfaces/relay.js";
import { StoreEnv, StorePutOptions, StoreWriteResult } from "../../../interfaces/relaystore.js";
import { getDeletionTargets, getEventAddress, getGiftWrapRecipients } from "../../nostr/NIP09.js";
import { META_COUNT, META_SEQ, addStoreScope, readCounter, setVanishPending, writeCounter } from "./env.js";
import { SEQ_MAX, adKey, caKey, delKey, exKey, idKey, isAddressableKind, isEphemeralKind, isHex64, isReplaceableKind, isU16, isU32, kcKey, pkcKey, pkcPrefix, readTsSeq, seqKey, tgKey, tgPrefix, u32Value, vanKey } from "./keys.js";
import { FLAG_CHECKED, FLAG_EXPIRES, FLAG_SCOPED, decodeIv, decodeRecordHeader, encodeIv, encodeRecord, encodeSummary, getExpiration, getIndexedTags, getRecordJson } from "./record.js";
import { followWords, putWords, removeWords } from "./words.js";

const PURGE_BATCH = 1000;

const writeResult = (status: "success" | "error", message: string, stored: boolean = false, seq: number = 0, replaced: number = 0, deleted: number = 0): StoreWriteResult =>
	({ status, message, stored, seq, replaced, deleted });

const getDTag = (tags: string[][]): string => {
	const d = tags.find(tag => tag[0] == "d")?.[1];
	return typeof d == "string" ? d : "";
};

/**
 * Why an event can't be encoded, "" when it can. The relay validates events long before
 * they get here; this only protects the fixed-width fields of the keys.
 */
const getInvalidReason = (event: MetadataEvent): string => {
	if (!event || !isHex64(event.id) || !isHex64(event.pubkey)) return "id and pubkey must be 64 hex chars";
	if (!isU16(event.kind)) return "kind out of range";
	if (!isU32(event.created_at)) return "created_at out of range";
	if (!isU16(event.tenantid)) return "tenantid out of range";
	if (!Array.isArray(event.tags) || typeof event.content != "string" || typeof event.sig != "string") return "malformed event";
	return "";
};

/**
 * Removes an event and every index entry that points to it. The keys are rebuilt from the
 * stored record. Must run inside a transaction.
 * @returns false when there is no event with that seq.
 */
const removeBySeq = (store: StoreEnv, seq: number): boolean => {
	const record = store.ev.get(seqKey(seq));
	if (record == undefined) return false;

	const header = decodeRecordHeader(record);
	const event = JSON.parse(getRecordJson(record)) as Event;
	const ts = header.created_at;

	store.ev.remove(seqKey(seq));
	store.id.remove(idKey(event.id));
	store.ca.remove(caKey(ts, seq));
	store.kc.remove(kcKey(header.kind, ts, seq));
	store.pkc.remove(pkcKey(event.pubkey, header.kind, ts, seq));
	for (const [name, value] of getIndexedTags(event.tags)) store.tg.remove(tgKey(name, value, ts, seq));
	if (header.expiration != 0) store.ex.remove(exKey(header.expiration, seq));
	removeWords(store, event, ts, seq);

	// `ad` only when it still points here: a newer version may have taken the address.
	if (isReplaceableKind(header.kind) || isAddressableKind(header.kind)) {
		const scope = (header.flags & FLAG_SCOPED) != 0 ? header.tenantid : 0;
		const key = adKey(scope, header.kind, event.pubkey, getDTag(event.tags));
		const current = store.ad.get(key);
		if (current != undefined && current.readUIntBE(4, 6) == seq) store.ad.remove(key);
	}

	writeCounter(store, META_COUNT, readCounter(store, META_COUNT) - 1);
	return true;
};

/**
 * NIP-62: whether the event falls under a request to vanish of its author, or of a
 * recipient when it is a gift wrap.
 */
const isVanished = (store: StoreEnv, event: MetadataEvent, scope: number): boolean => {
	const subjects = event.kind == 1059 ? getGiftWrapRecipients(event) : [event.pubkey];
	for (const subject of subjects) {
		const until = store.van.get(vanKey(scope, subject));
		if (until != undefined && event.created_at <= until.readUInt32BE(0)) return true;
	}
	return false;
};

/**
 * NIP-09: whether the author already deleted this event, by id or by address with a
 * deletion at least as new as the event. A gift wrap, also by whoever it is for.
 */
const isTombstoned = (store: StoreEnv, event: MetadataEvent, scope: number): boolean => {
	if ([event.pubkey, ...getGiftWrapRecipients(event)].some(author => store.del.get(delKey(scope, "e", author, event.id)) != undefined)) return true;
	const address = getEventAddress(event);
	if (address == null) return false;
	const deletedAt = store.del.get(delKey(scope, "a", event.pubkey, address));
	return deletedAt != undefined && deletedAt.readUInt32BE(0) >= event.created_at;
};

// Tombstones keep the newest deletion: an address is deleted up to that created_at.
const putTombstone = (store: StoreEnv, key: Buffer, ts: number): void => {
	const current = store.del.get(key);
	if (current == undefined || current.readUInt32BE(0) < ts) store.del.put(key, u32Value(ts));
};

/**
 * NIP-09: leaves a tombstone per target of a kind 5, whether or not the target is stored,
 * and removes the targets when `carryOut` is set. A gift wrap is signed by a throwaway key, so
 * whoever it is for may delete it (NIP-59). Must run inside a transaction.
 * @returns The number of events removed.
 */
const applyDeletion = (store: StoreEnv, event: MetadataEvent, scope: number, carryOut: boolean): number => {
	const targets = getDeletionTargets(event);
	let deleted = 0;

	for (const id of targets.ids) {
		putTombstone(store, delKey(scope, "e", event.pubkey, id), event.created_at);
		if (!carryOut) continue;
		const pointer = store.id.get(idKey(id));
		if (pointer == undefined) continue;
		const summary = store.ca.get(pointer);
		if (summary == undefined) continue;
		// Never a deletion or a request to vanish, and only of the same scope.
		const iv = decodeIv(summary);
		const targetScope = (iv.flags & FLAG_SCOPED) != 0 ? iv.tenantid : 0;
		if (iv.kind == 5 || iv.kind == 62 || targetScope != scope) continue;
		const seq = pointer.readUIntBE(4, 6);
		if (summary.toString("hex", 41, 73) != event.pubkey) {
			const wrap = iv.kind == 1059 ? store.ev.get(seqKey(seq)) : undefined;
			if (wrap == undefined || !getGiftWrapRecipients(JSON.parse(getRecordJson(wrap)) as Event).includes(event.pubkey)) continue;
		}
		if (removeBySeq(store, seq)) deleted++;
	}

	for (const address of targets.addresses) {
		putTombstone(store, delKey(scope, "a", event.pubkey, `${address.kind}:${address.pubkey}:${address.d}`), event.created_at);
		if (!carryOut) continue;
		const current = store.ad.get(adKey(scope, address.kind, address.pubkey, address.d));
		if (current == undefined || current.readUInt32BE(0) > event.created_at) continue;
		if (removeBySeq(store, current.readUIntBE(4, 6))) deleted++;
	}

	return deleted;
};

/**
 * Writes one event with its index entries. Must run inside a transaction.
 */
const putInTransaction = (store: StoreEnv, event: MetadataEvent, options: StorePutOptions): StoreWriteResult => {

	const now = options.now ?? Math.floor(Date.now() / 1000);
	const scope = options.scope;
	const ts = event.created_at;

	if (store.id.get(idKey(event.id)) != undefined) return writeResult("success", "duplicate");

	const expiration = getExpiration(event.tags);

	if (options.enforce) {
		// NIP-40
		if (expiration != 0 && expiration < now) return writeResult("success", "expired");
		// NIP-62
		if (isVanished(store, event, scope)) return writeResult("success", "vanished");
		// NIP-09. Deletions and requests to vanish can't be deleted.
		if (event.kind != 5 && event.kind != 62 && isTombstoned(store, event, scope)) return writeResult("success", "deleted");
	}

	// Replaceable and addressable events: one version per address. The newest created_at
	// wins and, on a tie, the lowest id; the loser is removed in this same transaction.
	let replaced = 0;
	const addressed = isReplaceableKind(event.kind) || isAddressableKind(event.kind);
	const addressKey = addressed ? adKey(scope, event.kind, event.pubkey, getDTag(event.tags)) : null;
	if (addressKey) {
		const current = store.ad.get(addressKey);
		if (current != undefined) {
			const currentTs = current.readUInt32BE(0);
			if (currentTs > ts || (currentTs == ts && current.toString("hex", 10, 42) <= event.id)) return writeResult("success", "superseded");
			if (removeBySeq(store, current.readUIntBE(4, 6))) replaced = 1;
		}
	}

	const seq = readCounter(store, META_SEQ) + 1;
	if (seq > SEQ_MAX) return writeResult("error", "seq exhausted");
	writeCounter(store, META_SEQ, seq);

	const flags = (expiration != 0 ? FLAG_EXPIRES : 0) | (options.checked == true ? FLAG_CHECKED : 0) | (scope != 0 ? FLAG_SCOPED : 0);
	const iv = encodeIv(event.tenantid, event.kind, flags);

	store.ev.put(seqKey(seq), encodeRecord(event, flags, options.receivedAt ?? now));
	store.id.put(idKey(event.id), caKey(ts, seq));
	store.ca.put(caKey(ts, seq), encodeSummary(event.tenantid, event.kind, flags, expiration, event.id, event.pubkey));
	store.kc.put(kcKey(event.kind, ts, seq), iv);
	store.pkc.put(pkcKey(event.pubkey, event.kind, ts, seq), iv);
	for (const [name, value] of getIndexedTags(event.tags)) store.tg.put(tgKey(name, value, ts, seq), iv);
	if (expiration != 0) store.ex.put(exKey(expiration, seq), u32Value(ts));
	putWords(store, event, ts, seq, iv);
	followWords(store, seq);
	if (addressKey) store.ad.put(addressKey, Buffer.concat([caKey(ts, seq), idKey(event.id)]));
	addStoreScope(store, scope);

	writeCounter(store, META_COUNT, readCounter(store, META_COUNT) + 1);

	// NIP-09
	let deleted = 0;
	if (event.kind == 5) deleted = applyDeletion(store, event, scope, options.enforce || options.carryOut == true);

	// NIP-62: nothing of this pubkey up to the request is taken back. Removing what is
	// already stored is purgeVanished, in batches outside this transaction.
	if (event.kind == 62) {
		const key = vanKey(scope, event.pubkey);
		const current = store.van.get(key);
		if (current == undefined || current.readUInt32BE(0) < ts) {
			store.van.put(key, u32Value(ts));
			if (options.trackVanish) setVanishPending(store, scope, event.pubkey, ts);
		}
	}

	return writeResult("success", "", true, seq, replaced, deleted);
};

/**
 * Stores events, all in one transaction. Ephemeral events are skipped, as are duplicates
 * and replaceable events older than the stored version; `message` says which.
 * @param store - The store, opened for writing.
 * @param events - Events with tenantid, and metadata if any. Content not compressed.
 * @param options - Scope and how strict the store has to be (see StorePutOptions).
 * @param each - received_at and checked of each event, when they are not the same for all.
 * @returns One result per event, in order.
 */
const putEvents = async (store: StoreEnv, events: MetadataEvent[], options: StorePutOptions, each?: { receivedAt?: number, checked?: boolean }[]): Promise<StoreWriteResult[]> => {

	const results: StoreWriteResult[] = [];

	try {
		await store.root.childTransaction(() => {
			for (const [index, event] of events.entries()) {
				const invalid = getInvalidReason(event);
				if (invalid != "") {
					results.push(writeResult("error", invalid));
					continue;
				}
				if (isEphemeralKind(event.kind)) {
					results.push(writeResult("success", "ephemeral"));
					continue;
				}
				results.push(putInTransaction(store, event, each ? { ...options, ...each[index] } : options));
			}
		});
	} catch (error) {
		// Nothing of the batch was committed.
		return events.map(() => writeResult("error", `transaction failed: ${error}`));
	}

	return results;
};

/**
 * Stores one event. See putEvents.
 */
const putEvent = async (store: StoreEnv, event: MetadataEvent, options: StorePutOptions): Promise<StoreWriteResult> =>
	(await putEvents(store, [event], options))[0];

/**
 * Removes events by id, with all their index entries, in one transaction.
 * @param store - The store, opened for writing.
 * @param ids - Event ids in hex.
 * @returns How many were stored and are now gone, -1 if the transaction failed.
 */
const deleteStoredEvents = async (store: StoreEnv, ids: string[]): Promise<number> => {
	let deleted = 0;
	try {
		await store.root.childTransaction(() => {
			for (const id of ids) {
				if (!isHex64(id)) continue;
				const pointer = store.id.get(idKey(id));
				if (pointer == undefined) continue;
				if (removeBySeq(store, pointer.readUIntBE(4, 6))) deleted++;
			}
		});
	} catch {
		return -1;
	}
	return deleted;
};

/**
 * Sets or clears the moderation bit of events. It lives in the record and in the summary of
 * `ca`; the other indexes only carry bits that never change.
 * @param store - The store, opened for writing.
 * @param ids - Event ids in hex.
 * @param checked - The new value of the bit.
 * @returns How many events changed, -1 if the transaction failed.
 */
const setChecked = async (store: StoreEnv, ids: string[], checked: boolean): Promise<number> => {
	let changed = 0;
	try {
		await store.root.childTransaction(() => {
			for (const id of ids) {
				if (!isHex64(id)) continue;
				const pointer = store.id.get(idKey(id));
				if (pointer == undefined) continue;
				const seq = pointer.readUIntBE(4, 6);
				const stored = store.ev.get(seqKey(seq));
				if (stored == undefined) continue;
				const flags = checked ? stored.readUInt8(1) | FLAG_CHECKED : stored.readUInt8(1) & ~FLAG_CHECKED;
				if (flags == stored.readUInt8(1)) continue;
				// Copies: what get returns must not be written on.
				const record = Buffer.from(stored);
				record.writeUInt8(flags, 1);
				store.ev.put(seqKey(seq), record);
				const key = caKey(pointer.readUInt32BE(0), seq);
				const summary = store.ca.get(key);
				if (summary != undefined) {
					const updated = Buffer.from(summary);
					updated.writeUInt8(flags, 4);
					store.ca.put(key, updated);
				}
				changed++;
			}
		});
	} catch {
		return -1;
	}
	return changed;
};

/**
 * NIP-40: removes the events whose expiration has passed, oldest expiration first.
 * @param store - The store, opened for writing.
 * @param now - Unix time; events with expiration < now go.
 * @returns The number of events removed, -1 if a transaction failed.
 */
const sweepExpired = async (store: StoreEnv, now: number = Math.floor(Date.now() / 1000)): Promise<number> => {
	let removed = 0;
	try {
		while (true) {
			const keys = Array.from(store.ex.getKeys({ end: exKey(now, 0), limit: PURGE_BATCH }));
			if (keys.length == 0) break;
			await store.root.childTransaction(() => {
				for (const key of keys) {
					if (removeBySeq(store, readTsSeq(key).seq)) removed++;
					// The entry of an event that is already gone: drop it or it comes back forever.
					else store.ex.remove(key);
				}
			});
			if (keys.length < PURGE_BATCH) break;
		}
	} catch {
		return -1;
	}
	return removed;
};

/**
 * NIP-62: removes what a pubkey that asked to vanish left behind: its own events up to the
 * request (its deletions too, but not its requests to vanish) and the gift wraps addressed to
 * it. Works in small transactions so a big account doesn't hold the writer.
 * @param store - The store, opened for writing.
 * @param scope - Scope the request was received in.
 * @param pubkey - The pubkey that asked to vanish.
 * @param until - created_at of the request.
 * @returns The number of events removed, -1 if a transaction failed.
 */
const purgeVanished = async (store: StoreEnv, scope: number, pubkey: string, until: number): Promise<number> => {
	if (!isHex64(pubkey) || !isU32(until)) return 0;

	const walks: { db: StoreEnv["pkc"], prefix: Buffer, giftWraps: boolean }[] = [
		{ db: store.pkc, prefix: pkcPrefix(pubkey), giftWraps: false },
		{ db: store.tg, prefix: tgPrefix("p", pubkey), giftWraps: true },
	];

	let removed = 0;
	try {
		for (const walk of walks) {
			let start = walk.prefix;
			const end = Buffer.concat([walk.prefix, Buffer.alloc(12, 0xFF)]);
			while (true) {
				const page = Array.from(walk.db.getRange({ start, end, limit: PURGE_BATCH }));
				if (page.length == 0) break;
				const seqs: number[] = [];
				for (const { key, value } of page) {
					const { ts, seq } = readTsSeq(key);
					const iv = decodeIv(value);
					const entryScope = (iv.flags & FLAG_SCOPED) != 0 ? iv.tenantid : 0;
					if (ts > until || entryScope != scope) continue;
					if (walk.giftWraps ? iv.kind != 1059 : iv.kind == 62) continue;
					seqs.push(seq);
				}
				if (seqs.length > 0) {
					await store.root.childTransaction(() => {
						for (const seq of seqs) if (removeBySeq(store, seq)) removed++;
					});
				}
				if (page.length < PURGE_BATCH) break;
				// Next page starts right after the last key read.
				start = Buffer.concat([page[page.length - 1].key, Buffer.from([0])]);
				await new Promise(resolve => setImmediate(resolve));
			}
		}
	} catch {
		return -1;
	}
	return removed;
};

export { putEvent, putEvents, deleteStoredEvents, setChecked, sweepExpired, purgeVanished };
