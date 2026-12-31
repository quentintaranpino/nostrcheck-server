import crypto from "crypto";
import sharp from "sharp";
import { mirrorFile } from "../blossom/BUD04.js";
import { getConfig } from "../config/core.js";
import { initRedis } from "../redis/client.js";
import { readProfiles } from "../relay/webevents.js";
import { HEX64 } from "../../interfaces/nostr.js";

// What the top bar and the phone tab bar show for the signed-in key: its own
// picture, otherwise the first letter of its name. One on another host is shown
// from a small copy made here: loading it on every page would tell that host
// who is browsing here.
type NavAvatar = { picture: string; initial: string; name: string };

const CACHE_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; value: NavAvatar | null }>();

// The copies, inside the page. One that failed is tried again after an hour.
const COPY_SIDE = 64;
const COPY_MAX_BYTES = 10 * 1024 * 1024;
const COPY_TIMEOUT_MS = 10000;
const COPY_SECONDS = 24 * 60 * 60;
const FAILED_SECONDS = 60 * 60;
const copying = new Set<string>();

/** A small copy of a picture as a data url, or empty when it can't be read. */
const shrinkPicture = async (file: Buffer): Promise<string> => {
	try {
		const copy = await sharp(file, { limitInputPixels: 50_000_000 }).rotate().resize(COPY_SIDE, COPY_SIDE, { fit: "cover" }).webp({ quality: 80 }).toBuffer();
		return `data:image/webp;base64,${copy.toString("base64")}`;
	} catch {
		return "";
	}
};

/** The copy of a picture on another host. Null while it is being made, the page doesn't wait for it. */
const getCopy = async (url: string): Promise<string | null> => {
	const key = `navavatar:${crypto.createHash("sha256").update(url).digest("hex")}`;
	const redis = await initRedis();
	const kept = await redis.get(key);
	if (kept != null) return kept == "none" ? "" : kept;
	if (copying.has(key)) return null;
	copying.add(key);
	(async () => {
		const download = await mirrorFile(url, COPY_MAX_BYTES, AbortSignal.timeout(COPY_TIMEOUT_MS));
		const copy = download.status == "success" ? await shrinkPicture(download.file.buffer) : "";
		await redis.set(key, copy || "none", { EX: copy ? COPY_SECONDS : FAILED_SECONDS });
	})().catch(() => undefined).finally(() => copying.delete(key));
	return null;
};

const ownHost = (url: string, host: string): boolean => {
	try {
		const target = new URL(url).hostname.toLowerCase();
		const base = String(getConfig(null, ["server", "host"]) || "").toLowerCase();
		const here = host.toLowerCase().replace(/:\d+$/, "");
		return [here, base, `cdn.${here}`, `cdn.${base}`].includes(target);
	} catch {
		return false;
	}
};

/**
 * The avatar of a signed-in key, from the newest kind 0 this relay holds.
 * @param pubkey - Hex pubkey of the session.
 * @param host - Host the page is served on.
 * @returns The avatar, or null when the key has no usable kind 0.
 */
const getNavAvatar = async (pubkey: string, host: string): Promise<NavAvatar | null> => {
	if (!HEX64.test(pubkey)) return null;
	const key = `${pubkey}|${host}`;
	const hit = cache.get(key);
	if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

	let value: NavAvatar | null = null;
	let waiting = false;
	try {
		const content = (await readProfiles([pubkey])).get(pubkey);
		const profile = content != undefined ? JSON.parse(content || "{}") : null;
		if (profile && typeof profile == "object") {
			const name = String(profile.display_name || profile.name || "").replace(/\s+/g, " ").trim().slice(0, 64);
			const picture = typeof profile.picture == "string" && /^https?:\/\/[^\s"'<>]+$/i.test(profile.picture) ? profile.picture : "";
			const copy = picture && !ownHost(picture, host) ? await getCopy(picture) : picture;
			waiting = copy == null;
			const initial = Array.from(name)[0]?.toUpperCase() || "";
			if (copy || initial) value = { picture: copy || "", initial, name };
		}
	} catch {
		value = null;
	}
	if (waiting) return value;
	if (cache.size > 5000) cache.clear();
	cache.set(key, { at: Date.now(), value });
	return value;
};

export { getNavAvatar, shrinkPicture };
export type { NavAvatar };
