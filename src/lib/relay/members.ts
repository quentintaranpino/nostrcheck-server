// https://github.com/nostr-protocol/nips/blob/master/43.md
//
// Relay membership. A relay with auth_required only lets members in: registered users plus the
// pubkeys an admin allowed (NIP-86 allowpubkey) or that joined with an invite code (kind 28934).
// pubkeys.relaymember overrides the default: 1 = member, 0 = left or removed, NULL = registered
// users are members, everyone else is not.

import { Event, finalizeEvent } from "nostr-tools";
import { hexToBytes } from "@noble/hashes/utils";

import { RowDataPacket } from "mysql2/promise";

import { connect, dbInsert, dbMultiSelect, dbUpdate } from "../database/core.js";
import { getConfig } from "../config/core.js";
import { getNewDate } from "../utils.js";
import { logger } from "../logger.js";
import { registerGauge } from "../diagnostics.js";
import { isRelayPubkeyBanned } from "./bans.js";
import { hasAccount, PENDING_ROW } from "../accounts.js";

const MEMBERSHIP_LIST_KIND = 13534;
const MEMBERSHIP_LIST_TTL_MS = 5 * 60 * 1000;

// Unregistered pubkeys get a row in `pubkeys` so bans and membership have something to point at.
const getPubkeyRowId = async (hex: string, comment: string): Promise<number> => {
	const existing = await dbMultiSelect(["id"], "pubkeys", "hex = ?", [hex], true);
	if (existing.length > 0) return Number(existing[0].id);
	return await dbInsert("pubkeys", ["hex", "createddate", "comments"], [hex, Math.floor(Date.now() / 1000), comment]);
};

// Restricted writes check the author of every event: a short cache keeps that off the DB.
// Membership changes drop the entry; a new registration shows up within a minute.
const MEMBER_CACHE_MS = 60 * 1000;
const MEMBER_CACHE_MAX = 50000;
const memberCache = new Map<string, { member: boolean, expires: number }>();

const isRelayMember = async (hex: string): Promise<boolean> => {
	if (isRelayPubkeyBanned(hex)) return false;
	const cached = memberCache.get(hex);
	if (cached && cached.expires > Date.now()) return cached.member;

	let member: boolean;
	const row = await dbMultiSelect(["relaymember"], "pubkeys", "hex = ?", [hex], true);
	if (row.length > 0 && row[0].relaymember != null) {
		member = Number(row[0].relaymember) == 1;
	} else {
		member = await hasAccount(hex);
	}

	if (memberCache.size >= MEMBER_CACHE_MAX) memberCache.clear();
	memberCache.set(hex, { member, expires: Date.now() + MEMBER_CACHE_MS });
	return member;
};

/**
 * Which of these pubkeys are not members any more (left, removed, banned or no longer
 * registered). For the connections already open; straight from the DB, in two queries.
 * @returns The pubkeys, or null when the DB can't tell: nobody is thrown out over an error.
 */
const getFormerMembers = async (hexes: string[]): Promise<string[] | null> => {
	if (hexes.length == 0) return [];
	try {
		const pool = await connect("getFormerMembers");
		const [overrides] = await pool.query<RowDataPacket[]>("SELECT hex, relaymember FROM pubkeys WHERE relaymember IS NOT NULL AND hex IN (?)", [hexes]);
		const [registered] = await pool.query<RowDataPacket[]>(`SELECT DISTINCT hex FROM registered WHERE hex IN (?) AND NOT ${PENDING_ROW}`, [hexes]);
		const members = new Set<string>(registered.map(row => row.hex));
		for (const row of overrides) if (Number(row.relaymember) == 1) members.add(row.hex); else members.delete(row.hex);
		return hexes.filter(hex => isRelayPubkeyBanned(hex) || !members.has(hex));
	} catch (error) {
		logger.error(`getFormerMembers - Error reading ${hexes.length} pubkeys: ${error}`);
		return null;
	}
};

// Signed membership lists, per domain. Dropped on every membership change.
const membershipLists = new Map<string, { event: Event, expires: number }>();

const setRelayMember = async (hex: string, member: boolean, comment: string): Promise<boolean> => {
	const rowId = await getPubkeyRowId(hex, comment);
	if (!rowId) return false;
	const updated = await dbUpdate("pubkeys", { relaymember: member ? 1 : 0, relaymemberdate: Math.floor(Date.now() / 1000) }, ["id"], [rowId]);
	if (updated) membershipLists.clear();
	memberCache.delete(hex);
	return updated;
};

const listAllowedPubkeys = async (): Promise<{ pubkey: string, reason: string }[]> => {
	const rows = await dbMultiSelect(["hex", "comments"], "pubkeys", "relaymember = 1", [], false);
	return rows.map(row => ({ pubkey: row.hex, reason: row.comments || "" }));
};

// Spends an invite code, one that is not for registering on a domain. Codes are single use; a used one is deactivated and records who took it.
const redeemClaim = async (code: string, hex: string): Promise<boolean> => {
	if (!code || code.length > 32) return false;
	const invite = await dbMultiSelect(["id"], "invitations", "code = ? AND active = 1 AND inviteeid IS NULL AND (domain IS NULL OR domain = '')", [code], true);
	if (invite.length == 0) return false;
	// Still active: two people with the same code may get here at once.
	const spent = await dbUpdate("invitations", { active: 0, inviteedate: getNewDate(), comments: `relay member ${hex}` }, ["id", "active"], [invite[0].id, 1]);
	if (!spent) return false;
	return await setRelayMember(hex, true, "nip43 claim");
};

const createClaim = async (code: string, originId: number): Promise<boolean> => {
	const existing = await dbMultiSelect(["id"], "invitations", "code = ?", [code], true);
	if (existing.length > 0) return false;
	const id = await dbInsert("invitations", ["active", "code", "originid", "createdate", "comments"], [1, code, originId, getNewDate(), "nip86 claim"]);
	return id > 0;
};

const listClaims = async (): Promise<string[]> => {
	const rows = await dbMultiSelect(["code"], "invitations", "active = 1 AND inviteeid IS NULL AND (domain IS NULL OR domain = '')", [], false);
	return rows.map(row => row.code);
};

const deleteClaim = async (code: string): Promise<boolean> =>
	await dbUpdate("invitations", { active: 0 }, ["code"], [code]);

/**
 * Kind 13534 membership list for a domain, signed with its server key (the NIP-11 `self`).
 * Built on demand and cached; null when the domain has no key or the query fails.
 */
const getMembershipList = async (domain: string): Promise<Event | null> => {
	const cached = membershipLists.get(domain);
	if (cached && cached.expires > Date.now()) return cached.event;

	const secretKey = getConfig(domain, ["server", "secretKey"]);
	if (!secretKey) return null;

	try {
		const registered = await dbMultiSelect(["DISTINCT r.hex AS hex"], `(SELECT hex FROM registered WHERE NOT ${PENDING_ROW}) r LEFT JOIN pubkeys p ON p.hex = r.hex`, "(p.relaymember IS NULL OR p.relaymember = 1)", [], false);
		const allowed = await dbMultiSelect(["hex"], "pubkeys", "relaymember = 1", [], false);
		const members = [...new Set([...registered, ...allowed].map(row => row.hex))].filter(hex => /^[a-f0-9]{64}$/.test(hex) && !isRelayPubkeyBanned(hex)).sort();

		const event = finalizeEvent({
			kind: MEMBERSHIP_LIST_KIND,
			created_at: Math.floor(Date.now() / 1000),
			tags: [["-"], ...members.map(hex => ["member", hex])],
			content: "",
		}, hexToBytes(secretKey));
		membershipLists.set(domain, { event, expires: Date.now() + MEMBERSHIP_LIST_TTL_MS });
		return event;
	} catch (error) {
		logger.error(`getMembershipList - Error building the membership list for ${domain}: ${error}`);
		return null;
	}
};

// Sizes logged by lib/diagnostics.ts, to see what grows.
registerGauge("relay.memberCache", () => memberCache.size);
registerGauge("relay.membershipLists", () => membershipLists.size);

export { MEMBERSHIP_LIST_KIND, getPubkeyRowId, isRelayMember, getFormerMembers, setRelayMember, listAllowedPubkeys, redeemClaim, createClaim, listClaims, deleteClaim, getMembershipList };
