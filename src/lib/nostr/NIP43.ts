// https://github.com/nostr-protocol/nips/blob/master/43.md
//
// The list of members of a relay, signed by it. Who is a member is decided in lib/relay/members.ts.

import { Event, finalizeEvent } from "nostr-tools";
import { hexToBytes } from "@noble/hashes/utils";

import { HEX64 } from "../../interfaces/nostr.js";
import { PENDING_ROW } from "../accounts.js";
import { getConfig } from "../config/core.js";
import { dbMultiSelect } from "../database/core.js";
import { registerGauge } from "../diagnostics.js";
import { logger } from "../logger.js";
import { isRelayPubkeyBanned } from "../relay/bans.js";
import { getMembersVersion } from "../relay/members.js";

const MEMBERSHIP_LIST_KIND = 13534;
const MEMBERSHIP_LIST_TTL_MS = 5 * 60 * 1000;

// Signed lists, per domain. Made again after any change of members.
const membershipLists = new Map<string, { event: Event, version: number, expires: number }>();
registerGauge("relay.membershipLists", () => membershipLists.size);

/**
 * Kind 13534 membership list for a domain, signed with its server key (the NIP-11 `self`).
 * Built on demand and cached; null when the domain has no key or the query fails.
 */
const getMembershipList = async (domain: string): Promise<Event | null> => {
	const version = getMembersVersion();
	const cached = membershipLists.get(domain);
	if (cached && cached.version == version && cached.expires > Date.now()) return cached.event;

	const secretKey = getConfig(domain, ["server", "secretKey"]);
	if (!secretKey) return null;

	try {
		const registered = await dbMultiSelect(["DISTINCT r.hex AS hex"], `(SELECT hex FROM registered WHERE NOT ${PENDING_ROW}) r LEFT JOIN pubkeys p ON p.hex = r.hex`, "(p.relaymember IS NULL OR p.relaymember = 1)", [], false);
		const allowed = await dbMultiSelect(["hex"], "pubkeys", "relaymember = 1", [], false);
		const members = [...new Set([...registered, ...allowed].map(row => row.hex))].filter(hex => HEX64.test(hex) && !isRelayPubkeyBanned(hex)).sort();

		const event = finalizeEvent({
			kind: MEMBERSHIP_LIST_KIND,
			created_at: Math.floor(Date.now() / 1000),
			tags: [["-"], ...members.map(hex => ["member", hex])],
			content: "",
		}, hexToBytes(secretKey));
		membershipLists.set(domain, { event, version, expires: Date.now() + MEMBERSHIP_LIST_TTL_MS });
		return event;
	} catch (error) {
		logger.error(`getMembershipList - Error building the membership list for ${domain}: ${error}`);
		return null;
	}
};

export { MEMBERSHIP_LIST_KIND, getMembershipList };
