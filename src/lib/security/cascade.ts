import net from "net";
import { dbMultiSelect, dbUpdate } from "../database/core.js";
import { logger } from "../logger.js";
import { getConfig } from "../config/core.js";
import { logAuditEvent } from "../audit/core.js";
import { banEntity, unbanEntity } from "./banned.js";
import { getIpRowId } from "./ips.js";
import { getPubkeyRowId, setRelayMember } from "../relay/members.js";
import { setRelayPubkeyBan } from "../relay/bans.js";
import { isTorExit, startTorExitList } from "./tor.js";
import { purgeServedFiles } from "../servecache.js";
import { QUARANTINED } from "../moderation/copies.js";
import { HEX64 } from "../../interfaces/nostr.js";

startTorExitList();

// Categories where banning a file is not enough: whoever uploaded it is banned
// too, from the pubkey and from the address it came from, and the rest of what
// they uploaded is pulled until someone reviews it.
const CASCADE_CATEGORIES = ["CSAM", "SERVICE_ABUSE"];


// Loopback, private and link-local ranges: a proxy or the server itself showing
// up as the source. Banning those would lock out everyone behind them.
const isPublicIp = (ip: string): boolean => {
	const version = net.isIP(ip);
	if (version == 0) return false;
	if (version == 4) {
		const [a, b] = ip.split(".").map(Number);
		if (a == 10 || a == 127 || a == 0) return false;
		if (a == 172 && b >= 16 && b <= 31) return false;
		if (a == 192 && b == 168) return false;
		if (a == 169 && b == 254) return false;
		if (a == 100 && b >= 64 && b <= 127) return false;
		return true;
	}
	const low = ip.toLowerCase();
	if (low == "::1" || low == "::") return false;
	if (low.startsWith("fc") || low.startsWith("fd") || low.startsWith("fe80")) return false;
	if (low.startsWith("::ffff:")) return isPublicIp(low.slice(7));
	return true;
};

// Cloudflare edges (cloudflare.com/ips). Rows from before the header fix of May
// 2026 stored the edge instead of the client, and the first backfill banned 145
// of them. An edge carries everyone else's traffic too, never ban one.
const cloudflareEdges = new net.BlockList();
for (const cidr of ["173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18",
	"190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14",
	"172.64.0.0/13", "131.0.72.0/22"]) {
	const [address, prefix] = cidr.split("/");
	cloudflareEdges.addSubnet(address, Number(prefix), "ipv4");
}
for (const cidr of ["2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32"]) {
	const [address, prefix] = cidr.split("/");
	cloudflareEdges.addSubnet(address, Number(prefix), "ipv6");
}
const isCloudflareEdge = (ip: string): boolean => {
	const version = net.isIP(ip);
	return version != 0 && cloudflareEdges.check(ip, version == 6 ? "ipv6" : "ipv4");
};

interface CascadeResult {
	pubkeys: number;
	ips: number;
	torSkipped: number;
	quarantined: number;
	message: string;
}

/**
 * Follow-up to a media ban in a cascade category (CSAM, SERVICE_ABUSE).
 *
 * The file ban covers every row of the hash, so the uploaders are every pubkey
 * and address that uploaded those bytes. For each of them:
 *   - the pubkey is banned (registered row if it has one, `pubkeys` otherwise),
 *     dropped from relay membership and banned in the relay's memory;
 *   - the upload IP is banned, when it is a public address and not a Tor exit;
 *   - every other active file of the pubkey is deactivated (quarantine, nothing
 *     is deleted) and its serve cache dropped, so it stops being served at once.
 *
 * Quarantined files keep their rows and bytes and are reactivated by hand after
 * review. The audit rows and the cache purge run after the response, a busy
 * uploader can have thousands of files.
 *
 * @returns null when the category doesn't cascade, the counts otherwise.
 */
const cascadeMediaBan = async (mediaId: number, category: string, reason: string, actor: string): Promise<CascadeResult | null> => {

	if (!CASCADE_CATEGORIES.includes(category)) return null;

	const origin = await dbMultiSelect(["original_hash"], "mediafiles", "id = ?", [mediaId], true);
	if (origin.length == 0 || !origin[0].original_hash) {
		logger.warn(`cascadeMediaBan - Media ${mediaId} not found, nothing to cascade`);
		return { pubkeys: 0, ips: 0, torSkipped: 0, quarantined: 0, message: "Cascade skipped: file not found." };
	}
	const hash = origin[0].original_hash;

	const uploads = await dbMultiSelect(["pubkey", "ip_address"], "mediafiles", "original_hash = ?", [hash], false);
	const serverPubkey = String(getConfig(null, ["server", "pubkey"]) || "").toLowerCase();
	const pubkeys = [...new Set(uploads.map(row => String(row.pubkey || "").toLowerCase()))]
		.filter(hex => HEX64.test(hex) && hex != serverPubkey);
	// Older rows stored the whole forwarding chain, "client, proxy" (the proxy
	// being Cloudflare). Only the first entry is the uploader; banning the rest
	// would block a CDN edge for everyone.
	const clientIps = [...new Set(uploads.map(row => String(row.ip_address || "").split(",")[0].trim()))].filter(ip => isPublicIp(ip) && !isCloudflareEdge(ip));
	// Tor exits are shared by everyone who leaves through them and the uploader
	// just picks another one: banning the address hurts the others and not them.
	// The pubkey ban and the quarantine still apply.
	const torIps = clientIps.filter(isTorExit);
	const ips = clientIps.filter(ip => !torIps.includes(ip));
	if (torIps.length > 0) logger.info(`cascadeMediaBan - media ${mediaId}: ${torIps.length} Tor exit address(es) not banned`);

	const cascadeReason = `Cascade from banned media ${mediaId} (${category})${reason ? ": " + reason : ""}`.slice(0, 150);
	let bannedPubkeys = 0;
	let bannedIps = 0;

	for (const hex of pubkeys) {
		const registered = await dbMultiSelect(["id"], "registered", "hex = ?", [hex], true);
		const result = registered.length > 0
			? await banEntity(Number(registered[0].id), "registered", cascadeReason, actor, "admin", category)
			: await banEntity(await getPubkeyRowId(hex, "ban cascade"), "pubkeys", cascadeReason, actor, "admin", category);
		if (result.status != "success") {
			logger.warn(`cascadeMediaBan - Could not ban pubkey ${hex}: ${result.message}`);
			continue;
		}
		const member = await dbMultiSelect(["id"], "pubkeys", "hex = ? AND relaymember = 1", [hex], true);
		if (member.length > 0) await setRelayMember(hex, false, "ban cascade");
		setRelayPubkeyBan(hex, true);
		bannedPubkeys++;
	}

	for (const ip of ips) {
		const rowId = await getIpRowId(ip, "ban cascade");
		if (!rowId) {
			logger.warn(`cascadeMediaBan - Could not store ip ${ip}`);
			continue;
		}
		const result = await banEntity(rowId, "ips", cascadeReason, actor, "admin", category);
		if (result.status != "success") {
			logger.warn(`cascadeMediaBan - Could not ban ip ${ip}: ${result.message}`);
			continue;
		}
		bannedIps++;
	}

	// Quarantine: read the active files first, for the audit and the cache purge,
	// then switch them off with one UPDATE per pubkey.
	const quarantined: { id: number, filename: string, pubkey: string, hash: string }[] = [];
	for (const hex of pubkeys) {
		const files = await dbMultiSelect(["id", "filename", "original_hash"], "mediafiles", "pubkey = ? AND active = '1'", [hex], false);
		if (files.length == 0) continue;
		const updated = await dbUpdate("mediafiles", { active: "0" }, ["pubkey", "active"], [hex, "1"]);
		if (!updated) {
			logger.error(`cascadeMediaBan - Could not quarantine the files of ${hex}`);
			continue;
		}
		for (const file of files) quarantined.push({ id: Number(file.id), filename: String(file.filename || ""), pubkey: hex, hash: String(file.original_hash || "") });
	}

	void (async () => {
		try {
			await purgeServedFiles(quarantined.map(file => ({ filename: file.filename, original_hash: file.hash, pubkey: file.pubkey })), { priority: 1 });
			for (const file of quarantined) {
				await logAuditEvent({
					eventtype: "deactivated",
					origintable: "mediafiles",
					originid: file.id,
					actor: actor,
					source: "admin",
					pubkey: file.pubkey,
					filehash: file.hash,
					previous_value: 1,
					new_value: 0,
					action: QUARANTINED,
					reason: cascadeReason,
					details: { cascadeFrom: mediaId, category },
				});
			}
		} catch (error) {
			logger.error(`cascadeMediaBan - Follow-up for media ${mediaId} failed: ${error}`);
		}
	})();

	logger.info(`cascadeMediaBan - media ${mediaId} (${category}) | pubkeys: ${bannedPubkeys} | ips: ${bannedIps} | quarantined: ${quarantined.length}`);

	return {
		pubkeys: bannedPubkeys,
		ips: bannedIps,
		torSkipped: torIps.length,
		quarantined: quarantined.length,
		message: `Uploader banned: ${bannedPubkeys} pubkey(s), ${bannedIps} IP(s)${torIps.length ? ` (${torIps.length} Tor exit(s) left open)` : ""}; ${quarantined.length} other file(s) quarantined.`,
	};
};

// A pubkey or address still tied to an active CSAM / SERVICE_ABUSE file keeps its
// ban, whatever happens to the one file being recategorised.
const placeholders = CASCADE_CATEGORIES.map(() => "?").join(", ");
const stillTiedByPubkey = async (hex: string): Promise<boolean> => {
	const rows = await dbMultiSelect(["m.id AS id"],
		`mediafiles m JOIN mediafiles o ON o.original_hash = m.original_hash JOIN banned b ON b.originid = CAST(o.id AS CHAR) AND b.origintable = 'mediafiles' AND b.active = 1 AND b.category IN (${placeholders})`,
		"m.pubkey = ?", [...CASCADE_CATEGORIES, hex], true);
	return rows.length > 0;
};
const stillTiedByIp = async (ip: string): Promise<boolean> => {
	const rows = await dbMultiSelect(["m.id AS id"],
		`mediafiles m JOIN mediafiles o ON o.original_hash = m.original_hash JOIN banned b ON b.originid = CAST(o.id AS CHAR) AND b.origintable = 'mediafiles' AND b.active = 1 AND b.category IN (${placeholders})`,
		"TRIM(SUBSTRING_INDEX(m.ip_address, ',', 1)) = ?", [...CASCADE_CATEGORIES, ip], true);
	return rows.length > 0;
};

/**
 * The files whose cascade still holds an uploader of this hash, although they are no longer CSAM
 * or SERVICE_ABUSE. The one that was let go first left the ban to the others, and none of those
 * would undo it: the ban carries the name of the first.
 */
const staleCascadesOf = async (hash: string): Promise<number[]> => {
	const rows = (await Promise.all(["registered", "pubkeys"].map(table => dbMultiSelect(["b.reason AS reason"],
		`mediafiles m JOIN ${table} r ON r.hex = m.pubkey JOIN banned b ON b.originid = CAST(r.id AS CHAR) AND b.origintable = '${table}' AND b.active = 1`,
		"m.original_hash = ? AND m.pubkey <> ''", [hash], false)))).flat();
	const ids = [...new Set(rows.map(row => Number(/^Cascade from banned media (\d+) \(/.exec(String(row.reason || ""))?.[1])).filter(id => id > 0))];
	const stale: number[] = [];
	for (const id of ids) {
		const held = await dbMultiSelect(["id"], "banned", `originid = ? AND origintable = 'mediafiles' AND active = 1 AND category IN (${placeholders})`, [String(id), ...CASCADE_CATEGORIES], true);
		if (held.length == 0) stale.push(id);
	}
	return stale;
};

/**
 * Undoes what cascadeMediaBan did for a file that no longer is CSAM or
 * SERVICE_ABUSE: lifts the pubkey and IP bans it created and reactivates the
 * files it quarantined. Run it after the category has changed, so the file
 * itself no longer counts. A pubkey or IP that is still tied to another active
 * CSAM / SERVICE_ABUSE file keeps its ban, and so do that pubkey's files.
 *
 * Cascade rows are found by their reason, "Cascade from banned media <id> (",
 * which is how cascadeMediaBan writes them.
 */
const undoCascade = async (mediaId: number, actor: string): Promise<{ lifted: number, kept: number, reactivated: number }> => {

	const prefix = `Cascade from banned media ${mediaId} (`;
	// mediaId is a number, so it can go into the literal; the literal takes the
	// column's collation, where a bound parameter would clash with it.
	const like = `'Cascade from banned media ${Number(mediaId)} (%'`;
	const bans = (await dbMultiSelect(["id", "originid", "origintable", "reason"], "banned",
		`active = 1 AND origintable IN ('registered', 'pubkeys', 'ips') AND reason LIKE ${like}`, [], false))
		.filter(row => String(row.reason || "").startsWith(prefix));

	let lifted = 0;
	let kept = 0;
	const keptPubkeys = new Set<string>();

	for (const ban of bans) {
		let key = "";
		let tied = false;
		if (ban.origintable == "ips") {
			const row = await dbMultiSelect(["ip"], "ips", "id = ?", [ban.originid], true);
			key = row.length > 0 ? String(row[0].ip) : "";
			tied = key != "" && await stillTiedByIp(key);
		} else {
			const row = await dbMultiSelect(["hex"], ban.origintable, "id = ?", [ban.originid], true);
			key = row.length > 0 ? String(row[0].hex) : "";
			tied = key != "" && await stillTiedByPubkey(key);
			if (tied) keptPubkeys.add(key);
		}
		if (tied) {
			kept++;
			logger.info(`undoCascade - media ${mediaId}: ${ban.origintable} ${key} keeps its ban, other CSAM/SERVICE_ABUSE files still point to it`);
			continue;
		}
		const result = await unbanEntity(Number(ban.originid), ban.origintable, actor, "admin");
		if (result.status == "success") {
			lifted++;
			if (ban.origintable != "ips" && key) setRelayPubkeyBan(key, false);
		} else {
			logger.warn(`undoCascade - Could not lift ${ban.origintable} ${ban.originid}: ${result.message}`);
		}
	}

	// The files this cascade switched off, from its own audit rows. Files of a
	// pubkey that kept its ban stay off.
	const audits = (await dbMultiSelect(["originid", "pubkey", "filehash", "reason"], "auditlog",
		`eventtype = 'deactivated' AND origintable = 'mediafiles' AND reason LIKE ${like}`, [], false))
		.filter(row => String(row.reason || "").startsWith(prefix) && !keptPubkeys.has(String(row.pubkey || "")));
	let reactivated = 0;
	const seen = new Set<number>();
	for (const row of audits) {
		const id = Number(row.originid);
		if (seen.has(id)) continue;
		seen.add(id);
		if (!await dbUpdate("mediafiles", { active: "1" }, ["id", "active"], [id, "0"])) continue;
		reactivated++;
		await logAuditEvent({
			eventtype: "activated",
			origintable: "mediafiles",
			originid: id,
			actor: actor,
			source: "admin",
			pubkey: String(row.pubkey || ""),
			filehash: String(row.filehash || ""),
			previous_value: 0,
			new_value: 1,
			action: "released from ban cascade",
			reason: `Cascade from banned media ${mediaId} undone`,
			details: { cascadeFrom: mediaId },
		});
	}

	logger.info(`undoCascade - media ${mediaId} | lifted: ${lifted} | kept: ${kept} | reactivated: ${reactivated}`);
	return { lifted, kept, reactivated };
};

/**
 * Changes the category of a file's ban. The ban covers every row of the hash,
 * so every active ban row of the hash moves. Leaving CSAM / SERVICE_ABUSE undoes
 * the cascade; entering them runs it.
 *
 * @returns null when the file has no active ban.
 */
const recategorizeMediaBan = async (mediaId: number, category: string, reason: string, actor: string): Promise<{ previous: string[], message: string } | null> => {

	const origin = await dbMultiSelect(["original_hash"], "mediafiles", "id = ?", [mediaId], true);
	if (origin.length == 0 || !origin[0].original_hash) return null;
	const hash = origin[0].original_hash;

	const bans = await dbMultiSelect(["b.id AS id", "b.originid AS originid", "b.category AS category"],
		"banned b JOIN mediafiles m ON m.id = b.originid", "b.origintable = 'mediafiles' AND b.active = 1 AND m.original_hash = ?", [hash], false);
	if (bans.length == 0) return null;

	const previous = [...new Set(bans.map(ban => String(ban.category || "")))];
	if (previous.length == 1 && previous[0] == category) return { previous, message: `Already ${category}.` };

	for (const ban of bans) {
		const fields: Record<string, string> = { category };
		if (reason) fields.reason = reason.slice(0, 150);
		await dbUpdate("banned", fields, ["id"], [ban.id]);
	}

	await logAuditEvent({
		eventtype: "recategorized",
		origintable: "mediafiles",
		originid: mediaId,
		actor: actor,
		source: "admin",
		filehash: hash,
		previous_value: previous.join(","),
		new_value: category,
		action: "ban category changed",
		reason: reason || "",
		details: { banIds: bans.map(ban => Number(ban.id)) },
	});

	const wasCascade = previous.some(name => CASCADE_CATEGORIES.includes(name));
	const isCascade = CASCADE_CATEGORIES.includes(category);
	let message = `Ban category changed from ${previous.join(", ") || "none"} to ${category}.`;

	if (wasCascade && !isCascade) {
		let lifted = 0, kept = 0, reactivated = 0;
		const undo = async (originId: number): Promise<void> => {
			const undone = await undoCascade(originId, actor);
			lifted += undone.lifted; kept += undone.kept; reactivated += undone.reactivated;
		};
		const own = [...new Set(bans.map(ban => Number(ban.originid)))];
		for (const originId of own) await undo(originId);
		for (const originId of await staleCascadesOf(hash)) if (!own.includes(originId)) await undo(originId);
		message += ` Uploader bans lifted: ${lifted}${kept ? ` (${kept} kept, still tied to other CSAM/SERVICE_ABUSE files)` : ""}; files reactivated: ${reactivated}.`;
	} else if (!wasCascade && isCascade) {
		const cascade = await cascadeMediaBan(mediaId, category, reason, actor);
		if (cascade) message += ` ${cascade.message}`;
	}

	return { previous, message };
};

export { cascadeMediaBan, undoCascade, recategorizeMediaBan, CASCADE_CATEGORIES, isPublicIp, isCloudflareEdge };
