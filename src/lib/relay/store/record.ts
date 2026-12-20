// Value codecs of the relay LMDB store.
//
//   iv       tenant(2) kind(2) flags(1)                          value of kc, pkc and tg
//   summary  tenant(2) kind(2) flags(1) exp(4) id(32) pubkey(32)  value of ca
//   record   version(1) flags(1) tenant(2) kind(2) ts(4) received_at(4) exp(4) metaLen(2)
//            meta(JSON) event(JSON)                               value of ev
//
// The event JSON is stored exactly as it is served, so answering a REQ needs no stringify.

import { Event } from "nostr-tools";

import { StoreIv, StoreRecord, StoreRecordHeader, StoreSummary } from "../../../interfaces/relaystore.js";
import { U32_MAX } from "./keys.js";

const RECORD_VERSION = 1;
const RECORD_HEADER_LENGTH = 20;
const SUMMARY_LENGTH = 73;
const IV_LENGTH = 5;

const FLAG_EXPIRES = 1;
const FLAG_CHECKED = 2;
// Written with scope = tenant (isolated tenant): the keys of `ad` are rebuilt from it on delete.
const FLAG_SCOPED = 4;
// Index entries only carry the bits that never change after the event is written.
const IV_FLAGS = FLAG_EXPIRES | FLAG_SCOPED;

const SINGLE_LETTER = /^[a-zA-Z]$/;

/**
 * NIP-40 expiration of an event, capped to 32 bits.
 * @param tags - The event tags.
 * @returns The expiration timestamp, 0 when the event has none or it is not a number.
 */
const getExpiration = (tags: string[][]): number => {
	const tag = tags.find(t => t[0] == "expiration");
	if (!tag || tag.length < 2) return 0;
	const expiration = Number(tag[1]);
	if (!Number.isFinite(expiration) || expiration <= 0) return 0;
	return Math.min(Math.floor(expiration), U32_MAX);
};

/**
 * The tags `tg` indexes: single-letter names with a string value, one entry per name + value.
 * @param tags - The event tags.
 * @returns Unique [name, value] pairs.
 */
const getIndexedTags = (tags: string[][]): [string, string][] => {
	const seen = new Set<string>();
	const indexed: [string, string][] = [];
	for (const tag of tags) {
		if (typeof tag[0] != "string" || !SINGLE_LETTER.test(tag[0]) || typeof tag[1] != "string") continue;
		const key = `${tag[0]}:${tag[1]}`;
		if (seen.has(key)) continue;
		seen.add(key);
		indexed.push([tag[0], tag[1]]);
	}
	return indexed;
};

/**
 * The event as it goes on the wire: the seven NIP-01 fields, without tenantid or metadata.
 */
const serializeEvent = (event: Event): string =>
	JSON.stringify({ id: event.id, pubkey: event.pubkey, created_at: event.created_at, kind: event.kind, tags: event.tags, content: event.content, sig: event.sig });

const encodeIv = (tenantid: number, kind: number, flags: number): Buffer => {
	const iv = Buffer.allocUnsafe(IV_LENGTH);
	iv.writeUInt16BE(tenantid, 0);
	iv.writeUInt16BE(kind, 2);
	iv.writeUInt8(flags & IV_FLAGS, 4);
	return iv;
};

// Also reads the head of a summary, which starts with the same five bytes.
const decodeIv = (value: Buffer): StoreIv => ({
	tenantid: value.readUInt16BE(0),
	kind: value.readUInt16BE(2),
	flags: value.readUInt8(4),
});

const encodeSummary = (tenantid: number, kind: number, flags: number, expiration: number, id: string, pubkey: string): Buffer => {
	const summary = Buffer.allocUnsafe(SUMMARY_LENGTH);
	summary.writeUInt16BE(tenantid, 0);
	summary.writeUInt16BE(kind, 2);
	summary.writeUInt8(flags, 4);
	summary.writeUInt32BE(expiration, 5);
	summary.write(id, 9, 32, "hex");
	summary.write(pubkey, 41, 32, "hex");
	return summary;
};

const decodeSummary = (value: Buffer): StoreSummary => ({
	...decodeIv(value),
	expiration: value.readUInt32BE(5),
	id: value.toString("hex", 9, 41),
	pubkey: value.toString("hex", 41, 73),
});

/**
 * Builds the `ev` record of an event.
 * @param event - The event, with its tenant and metadata.
 * @param flags - FLAG_* bits.
 * @param receivedAt - When the relay took it.
 * @returns The record, ready to put.
 */
const encodeRecord = (event: Event & { tenantid: number, metadata?: { [key: string]: string | string[] } }, flags: number, receivedAt: number): Buffer => {
	let meta = event.metadata && Object.keys(event.metadata).length > 0 ? Buffer.from(JSON.stringify(event.metadata), "utf8") : Buffer.alloc(0);
	// metaLen is 16 bits. Metadata is derived from the event, so it can be dropped.
	if (meta.length > 0xFFFF) meta = Buffer.alloc(0);
	const json = Buffer.from(serializeEvent(event), "utf8");
	const record = Buffer.allocUnsafe(RECORD_HEADER_LENGTH + meta.length + json.length);
	record.writeUInt8(RECORD_VERSION, 0);
	record.writeUInt8(flags, 1);
	record.writeUInt16BE(event.tenantid, 2);
	record.writeUInt16BE(event.kind, 4);
	record.writeUInt32BE(event.created_at, 6);
	record.writeUInt32BE(receivedAt, 10);
	record.writeUInt32BE(getExpiration(event.tags), 14);
	record.writeUInt16BE(meta.length, 18);
	meta.copy(record, RECORD_HEADER_LENGTH);
	json.copy(record, RECORD_HEADER_LENGTH + meta.length);
	return record;
};

const decodeRecordHeader = (record: Buffer): StoreRecordHeader => ({
	version: record.readUInt8(0),
	flags: record.readUInt8(1),
	tenantid: record.readUInt16BE(2),
	kind: record.readUInt16BE(4),
	created_at: record.readUInt32BE(6),
	received_at: record.readUInt32BE(10),
	expiration: record.readUInt32BE(14),
	metaLength: record.readUInt16BE(18),
});

/**
 * The event JSON of a record, as stored.
 */
const getRecordJson = (record: Buffer): string => record.toString("utf8", RECORD_HEADER_LENGTH + record.readUInt16BE(18));

const decodeRecord = (record: Buffer): StoreRecord => {
	const header = decodeRecordHeader(record);
	let metadata: { [key: string]: string | string[] } = {};
	if (header.metaLength > 0) {
		try {
			metadata = JSON.parse(record.toString("utf8", RECORD_HEADER_LENGTH, RECORD_HEADER_LENGTH + header.metaLength));
		} catch {
			metadata = {};
		}
	}
	return { ...header, metadata, json: getRecordJson(record) };
};

export {
	RECORD_VERSION, RECORD_HEADER_LENGTH, SUMMARY_LENGTH, IV_LENGTH, FLAG_EXPIRES, FLAG_CHECKED, FLAG_SCOPED,
	getExpiration, getIndexedTags, serializeEvent, encodeIv, decodeIv, encodeSummary, decodeSummary, encodeRecord, decodeRecordHeader, getRecordJson, decodeRecord,
};
