import net from "net";
import { dbMultiSelect, dbUpdate } from "../database/core.js";
import { logger } from "../logger.js";
import { getConfig } from "../config/core.js";
import { initRedis } from "../redis/client.js";
import { logAuditEvent } from "../audit/core.js";
import { banEntity } from "./banned.js";
import { getIpRowId } from "./ips.js";
import { getPubkeyRowId, setRelayMember } from "../relay/members.js";
import { setRelayPubkeyBan } from "../relay/bans.js";
import { isTorExit, startTorExitList } from "./tor.js";

const redisCore = await initRedis(0, false);
startTorExitList();

// Categories where banning a file is not enough: whoever uploaded it is banned
// too, from the pubkey and from the address it came from, and the rest of what
// they uploaded is pulled until someone reviews it.
const CASCADE_CATEGORIES = ["CSAM", "SERVICE_ABUSE"];

const HEX64 = /^[a-f0-9]{64}$/;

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
			await redisCore.delByFilenames(quarantined.map(file => file.filename));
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
					action: "quarantined by ban cascade",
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

export { cascadeMediaBan, CASCADE_CATEGORIES };
