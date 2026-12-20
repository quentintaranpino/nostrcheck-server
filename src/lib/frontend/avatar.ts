import { dbMultiSelect } from "../database/core.js";
import { getConfig } from "../config/core.js";

// What the top bar and the phone tab bar show for the signed-in key: its own
// picture when this server hosts it, otherwise the first letter of its name.
// A picture on another host is left out on purpose: loading it on every page
// would tell that host who is browsing here.
type NavAvatar = { picture: string; initial: string; name: string };

const CACHE_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; value: NavAvatar | null }>();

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
	if (!/^[a-f0-9]{64}$/.test(pubkey)) return null;
	const key = `${pubkey}|${host}`;
	const hit = cache.get(key);
	if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

	let value: NavAvatar | null = null;
	try {
		const rows = await dbMultiSelect(["content"], "events", "pubkey = ? AND kind = 0 AND active = 1 ORDER BY created_at DESC", [pubkey], true);
		const profile = rows.length ? JSON.parse(String(rows[0].content || "{}")) : null;
		if (profile && typeof profile == "object") {
			const name = String(profile.display_name || profile.name || "").replace(/\s+/g, " ").trim().slice(0, 64);
			const picture = typeof profile.picture == "string" && /^https?:\/\/[^\s"'<>]+$/i.test(profile.picture) && ownHost(profile.picture, host) ? profile.picture : "";
			const initial = Array.from(name)[0]?.toUpperCase() || "";
			if (picture || initial) value = { picture, initial, name };
		}
	} catch {
		value = null;
	}
	if (cache.size > 5000) cache.clear();
	cache.set(key, { at: Date.now(), value });
	return value;
};

export { getNavAvatar };
export type { NavAvatar };
