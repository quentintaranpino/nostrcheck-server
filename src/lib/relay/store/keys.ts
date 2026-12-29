// Key codecs of the relay LMDB store. Every key is a fixed-length Buffer (but the words, see words.ts) with big-endian
// integers, so the byte order LMDB sorts by is the numeric order. Layouts:
//
//   ev    seq(6)
//   id    id(32)
//   ca    ts(4) seq(6)
//   kc    kind(2) ts(4) seq(6)
//   pkc   pubkey(32) kind(2) ts(4) seq(6)
//   tg    name(1) vhash(16) ts(4) seq(6)
//   ad    scope(2) kind(2) pubkey(32) dhash(16)
//   ex    exp(4) seq(6)
//   del   scope(2) type(1) pubkey(32) target(32 | 16)
//   van   scope(2) pubkey(32)
//   wd    word 0x00 ts(4) seq(6)
//   wc    word
//
// Index keys end in ts + seq: a reverse range over a prefix reads newest first.

import crypto from "crypto";
import { HEX64 } from "../../../interfaces/nostr.js";

const SEQ_MAX = 0xFFFFFFFFFFFF;
const U32_MAX = 0xFFFFFFFF;
const U16_MAX = 0xFFFF;
const TS_SEQ_LENGTH = 10;

const isHex64 = (value: unknown): value is string => typeof value == "string" && HEX64.test(value);
const isU32 = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= U32_MAX;
const isU16 = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= U16_MAX;

// Same ranges as lib/nostr/NIP01.ts. Repeated here because that module loads the logger and
// the relay pool, and the store is also opened from worker threads.
const isReplaceableKind = (kind: number): boolean => (kind >= 10000 && kind < 20000) || kind == 0 || kind == 3;
const isAddressableKind = (kind: number): boolean => kind >= 30000 && kind < 40000;
const isEphemeralKind = (kind: number): boolean => kind >= 20000 && kind < 30000;

/**
 * First 16 bytes of the sha256 of a string: tag values, d identifiers and addresses are
 * indexed by it, so their keys have a fixed length whatever the value.
 * @param value - The string to hash.
 * @returns A 16-byte Buffer.
 */
const hash16 = (value: string): Buffer => crypto.createHash("sha256").update(value, "utf8").digest().subarray(0, 16);

const seqKey = (seq: number): Buffer => {
	const key = Buffer.allocUnsafe(6);
	key.writeUIntBE(seq, 0, 6);
	return key;
};

const idKey = (id: string): Buffer => Buffer.from(id, "hex");

const caKey = (ts: number, seq: number): Buffer => {
	const key = Buffer.allocUnsafe(10);
	key.writeUInt32BE(ts, 0);
	key.writeUIntBE(seq, 4, 6);
	return key;
};

const kcPrefix = (kind: number): Buffer => {
	const key = Buffer.allocUnsafe(2);
	key.writeUInt16BE(kind, 0);
	return key;
};

const pkcPrefix = (pubkey: string, kind?: number): Buffer => {
	const key = Buffer.allocUnsafe(kind == undefined ? 32 : 34);
	key.write(pubkey, 0, 32, "hex");
	if (kind != undefined) key.writeUInt16BE(kind, 32);
	return key;
};

/**
 * Prefix of a tag in `tg`: the tag letter and the hash of its value.
 * @param name - Single-letter tag name.
 * @param value - Tag value.
 */
const tgPrefix = (name: string, value: string): Buffer => {
	const key = Buffer.allocUnsafe(17);
	key.writeUInt8(name.charCodeAt(0), 0);
	hash16(value).copy(key, 1);
	return key;
};

/**
 * An index key: the prefix followed by ts + seq.
 */
const indexKey = (prefix: Buffer, ts: number, seq: number): Buffer => {
	const key = Buffer.allocUnsafe(prefix.length + TS_SEQ_LENGTH);
	prefix.copy(key, 0);
	key.writeUInt32BE(ts, prefix.length);
	key.writeUIntBE(seq, prefix.length + 4, 6);
	return key;
};

const kcKey = (kind: number, ts: number, seq: number): Buffer => indexKey(kcPrefix(kind), ts, seq);
const pkcKey = (pubkey: string, kind: number, ts: number, seq: number): Buffer => indexKey(pkcPrefix(pubkey, kind), ts, seq);
const tgKey = (name: string, value: string, ts: number, seq: number): Buffer => indexKey(tgPrefix(name, value), ts, seq);
const exKey = (expiration: number, seq: number): Buffer => caKey(expiration, seq);

/**
 * Key of the current version of a replaceable or addressable event.
 * @param scope - 0 for the shared space, the tenant id for an isolated tenant.
 * @param d - The d identifier; ignored for replaceable kinds.
 */
const adKey = (scope: number, kind: number, pubkey: string, d: string): Buffer => {
	const key = Buffer.alloc(52);
	key.writeUInt16BE(scope, 0);
	key.writeUInt16BE(kind, 2);
	key.write(pubkey, 4, 32, "hex");
	if (isAddressableKind(kind)) hash16(d).copy(key, 36);
	return key;
};

/**
 * Key of a NIP-09 tombstone. The pubkey is the one that asked for the deletion, so a
 * kind 5 from someone else never blocks an event.
 * @param type - "e" for an event id, "a" for an address.
 * @param target - The event id in hex, or the address as written in an `a` tag.
 */
const delKey = (scope: number, type: "e" | "a", pubkey: string, target: string): Buffer => {
	const key = Buffer.allocUnsafe(type == "e" ? 67 : 51);
	key.writeUInt16BE(scope, 0);
	key.writeUInt8(type.charCodeAt(0), 2);
	key.write(pubkey, 3, 32, "hex");
	if (type == "e") key.write(target, 35, 32, "hex");
	else hash16(target).copy(key, 35);
	return key;
};

const vanKey = (scope: number, pubkey: string): Buffer => {
	const key = Buffer.allocUnsafe(34);
	key.writeUInt16BE(scope, 0);
	key.write(pubkey, 2, 32, "hex");
	return key;
};

const metaKey = (name: string): Buffer => Buffer.from(name, "utf8");

/**
 * created_at and seq of an index key (its last 10 bytes).
 */
const readTsSeq = (key: Buffer): { ts: number, seq: number } => {
	const offset = key.length - TS_SEQ_LENGTH;
	return { ts: key.readUInt32BE(offset), seq: key.readUIntBE(offset + 4, 6) };
};

/**
 * Bounds of a newest-first walk over a prefix, for getRange with reverse. lmdb-js takes
 * `start` inclusive and `end` exclusive in both directions: the start is until + the highest
 * seq, and the end is since + seq 0, which no event has (seq starts at 1).
 * @param prefix - Key prefix (empty for `ca`).
 * @param since - Lowest created_at, inclusive.
 * @param until - Highest created_at, inclusive.
 */
const reverseRange = (prefix: Buffer, since: number, until: number): { start: Buffer, end: Buffer } => ({
	start: indexKey(prefix, until, SEQ_MAX),
	end: indexKey(prefix, since, 0),
});

const u32Value = (value: number): Buffer => {
	const buffer = Buffer.allocUnsafe(4);
	buffer.writeUInt32BE(value, 0);
	return buffer;
};

export {
	SEQ_MAX, U32_MAX, U16_MAX, TS_SEQ_LENGTH,
	isHex64, isU32, isU16, isReplaceableKind, isAddressableKind, isEphemeralKind,
	hash16, seqKey, idKey, caKey, kcPrefix, pkcPrefix, tgPrefix, indexKey, kcKey, pkcKey, tgKey, exKey, adKey, delKey, vanKey, metaKey,
	readTsSeq, reverseRange, u32Value,
};
