import crypto from "crypto";
import { dbInsert, dbMultiSelect, dbTransaction } from "./database/core.js";
import { getConfig, isModuleEnabled } from "./config/core.js";
import { logger } from "./logger.js";
import { getNewDate } from "./utils.js";

// Without the characters that get confused when somebody types a code by hand.
const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const CODE_LENGTH = 12;

interface Invite {
	code: string;
	domain: string;
	active: boolean;
	created: number;
	// Who used it and when, empty while nobody has.
	usedBy: string;
	usedAt: number;
}

interface InviteAddress {
	id: number;
	username: string;
	domain: string;
	active: boolean;
}

// The invites of one address: how many it can still make, and the ones it has.
interface AddressInvites {
	id: number;
	address: string;
	domain: string;
	left: number;
	invites: Invite[];
}

/**
 * Generates a random invite code.
 */
const generateInviteCode = (): string =>
	Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join("");

/**
 * Whether an invite code can be used to register on a domain.
 * @param inviteCode - The code.
 * @param registeredId - A registration that may have the code already: its owner can try again with it.
 * @param domain - Where it is used. A code without a domain is good for any of them.
 */
const validateInviteCode = async (inviteCode: string, registeredId: number = 0, domain: string = ""): Promise<boolean> => {
	if (!inviteCode) return false;
	// The codes of a banned user stop working with them.
	const result = await dbMultiSelect(["id"], "invitations",
		"code = ? AND (inviteeid IS NULL OR inviteeid = ?) AND active = '1' AND (domain IS NULL OR domain = '' OR domain = ?) AND NOT EXISTS (SELECT 1 FROM banned WHERE banned.origintable = 'registered' AND banned.active = '1' AND banned.originid = CAST(invitations.originid AS CHAR))",
		[inviteCode, registeredId, domain], true);
	return result.length > 0;
};

/**
 * How many invites each address of a domain can make: none unless the domain asks for one.
 */
const invitesPerUser = (domain: string): number => {
	if (!isModuleEnabled("register", domain) || getConfig(domain, ["register", "requireinvite"]) != true) return 0;
	return Math.min(1000, Math.max(0, Math.floor(Number(getConfig(domain, ["register", "invitesPerUser"])) || 0)));
};

const canInvite = (address: InviteAddress): boolean => address.active && invitesPerUser(address.domain) > 0;

/**
 * The invites of a person, address by address, newest first. The ones an admin gave them too.
 * @param addresses - The addresses of the person.
 */
const getInvites = async (addresses: InviteAddress[]): Promise<AddressInvites[]> => {
	const inviting = addresses.filter(canInvite);
	if (inviting.length == 0) return [];
	const rows = await dbMultiSelect(
		["originid", "code", "domain", "active", "UNIX_TIMESTAMP(createdate) AS created", "UNIX_TIMESTAMP(inviteedate) AS used",
			"(SELECT CONCAT(r.username, '@', r.domain) FROM registered r WHERE r.id = invitations.inviteeid) AS usedby"],
		"invitations", `originid IN (${inviting.map(() => "?").join(", ")}) ORDER BY id DESC LIMIT 500`, inviting.map(address => address.id), false);
	return inviting.map(address => {
		const own = rows.filter(row => Number(row.originid) == address.id);
		return {
			id: address.id,
			address: `${address.username}@${address.domain}`,
			domain: address.domain,
			left: Math.max(0, invitesPerUser(address.domain) - own.length),
			invites: own.map(row => ({
				code: String(row.code), domain: String(row.domain || ""), active: Number(row.active) == 1, created: Number(row.created) || 0,
				usedBy: row.usedby ? String(row.usedby) : "", usedAt: Number(row.used) || 0,
			})),
		};
	});
};

/**
 * Makes an invite for an address, if it has any left.
 * @param address - An address of whoever asks for it.
 * @returns The code, "none" when there are none left, or null when it could not be saved.
 */
const createInvite = async (address: InviteAddress): Promise<{ code: string } | "none" | null> => {
	if (!canInvite(address)) return "none";
	return dbTransaction("createInvite", async conn => {
		// Two requests at once take turns, so neither goes over the limit.
		await conn.execute("SELECT id FROM registered WHERE id = ? FOR UPDATE", [address.id]);
		const [rows] = await conn.execute("SELECT COUNT(*) AS n FROM invitations WHERE originid = ?", [address.id]);
		if (Number((rows as { n: number }[])[0]?.n) >= invitesPerUser(address.domain)) return "none" as const;
		const code = generateInviteCode();
		await conn.execute("INSERT INTO invitations (active, code, originid, domain, createdate) VALUES (1, ?, ?, ?, ?)", [code, address.id, address.domain, getNewDate()]);
		logger.info(`createInvite - ${address.username}@${address.domain} made an invite`);
		return { code };
	});
};

const ADD_MAX = 100;

/**
 * Adds invites from the dashboard.
 * @param row - What the form sent: domain (empty, any), origin (name@domain of who gives them; empty,
 * the admin), count and comments.
 * @param admin - Pubkey of the admin.
 * @returns How many were added, or what is wrong, in words.
 */
const addInvites = async (row: Record<string, unknown>, admin: string): Promise<number | string> => {
	const domain = String(row.domain ?? "").trim();
	const origin = String(row.origin ?? "").trim();
	const count = Number(row.count ?? 1);
	if (!Number.isInteger(count) || count < 1 || count > ADD_MAX) return `Between 1 and ${ADD_MAX} at a time`;
	if (domain != "" && (await dbMultiSelect(["id"], "domains", "domain = ?", [domain], true)).length == 0) return `${domain} is not a domain of this server`;
	const at = origin.lastIndexOf("@");
	const found = origin != ""
		? await dbMultiSelect(["id", "domain"], "registered", at > 0 ? "username = ? AND domain = ?" : "username = ?", at > 0 ? [origin.slice(0, at), origin.slice(at + 1)] : [origin], false)
		: await dbMultiSelect(["id", "domain"], "registered", "hex = ? ORDER BY active DESC, id ASC", [admin], true);
	const [from] = found;
	if (!from) return origin != "" ? `Nobody here is called ${origin}` : "Write whose invites they are";
	// The same name can be somebody else on another domain.
	if (origin != "" && at <= 0 && found.length > 1) return `${origin} exists on several domains. Write it whole, like ${origin}@${from.domain}`;
	let added = 0;
	for (let i = 0; i < count; i++) {
		const id = await dbInsert("invitations", ["active", "code", "originid", "domain", "createdate", "comments"],
			[row.active == null ? 1 : Number(row.active) == 1 ? 1 : 0, generateInviteCode(), Number(from.id), domain, getNewDate(), String(row.comments ?? "").slice(0, 150)]);
		if (id > 0) added++;
	}
	return added > 0 ? added : "The invites could not be saved";
};

const PEOPLE_MAX = 6;

/**
 * Names that match what is being typed, for the forms of the dashboard.
 * @param typed - Part of a name, or name@part of a domain.
 * @returns Up to six active addresses, those that start like it first.
 */
const suggestPeople = async (typed: string): Promise<string[]> => {
	const escaped = (text: string): string => text.replace(/[\\%_]/g, "\\$&");
	const at = typed.indexOf("@");
	const name = escaped((at >= 0 ? typed.slice(0, at) : typed).trim().slice(0, 64));
	const domain = at >= 0 ? escaped(typed.slice(at + 1).trim().slice(0, 100)) : "";
	if (name == "") return [];
	const rows = await dbMultiSelect(["username", "domain"], "registered",
		`active = 1 AND username LIKE ?${at >= 0 ? " AND domain LIKE ?" : ""} ORDER BY username LIKE ? DESC, CHAR_LENGTH(username), username, domain LIMIT ${PEOPLE_MAX}`,
		[at >= 0 ? name : `%${name}%`, ...(at >= 0 ? [`${domain}%`] : []), `${name}%`], false);
	return rows.map(row => `${row.username}@${row.domain}`);
};

export { addInvites, suggestPeople, generateInviteCode, validateInviteCode, invitesPerUser, canInvite, getInvites, createInvite };
export type { AddressInvites, Invite, InviteAddress };
