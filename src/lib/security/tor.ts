import net from "net";
import { logger } from "../logger.js";

// Tor exit addresses, refreshed every hour from Onionoo (the Tor Project's relay
// directory). The bulk exit list only has IPv4; Onionoo has the IPv6 exits too.
// Nothing about this server or its users goes out: it is a plain GET of a
// public list. If a refresh fails, the previous list stays.
//
// Used where an IP ban would hit everyone behind a shared exit: the ban cascade
// skips these addresses and Tor uploads are held for review instead.

const ONIONOO_URL = "https://onionoo.torproject.org/details?flag=Exit&running=true&fields=exit_addresses,or_addresses";
const REFRESH_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 30 * 1000;

let exits = new Set<string>();
let lastRefresh = 0;
let refreshing: Promise<void> | null = null;
let timer: NodeJS.Timeout | null = null;

// One spelling per address: lower case, no brackets, IPv4-mapped IPv6 unwrapped.
const normalizeIp = (ip: string): string => {
	let value = String(ip || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
	if (value.startsWith("::ffff:") && net.isIPv4(value.slice(7))) value = value.slice(7);
	return value;
};

// or_addresses come as "1.2.3.4:9001" or "[2001:db8::1]:443".
const stripPort = (address: string): string => {
	const bracketed = address.match(/^\[([^\]]+)\]/);
	if (bracketed) return bracketed[1];
	return address.split(":").length == 2 ? address.split(":")[0] : address;
};

const refreshTorExits = async (): Promise<void> => {
	if (refreshing) return refreshing;
	refreshing = (async () => {
		try {
			const response = await fetch(ONIONOO_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const body = await response.json() as { relays?: { exit_addresses?: string[], or_addresses?: string[] }[] };
			const next = new Set<string>();
			for (const relay of body.relays || []) {
				for (const address of relay.exit_addresses || []) next.add(normalizeIp(address));
				for (const address of relay.or_addresses || []) next.add(normalizeIp(stripPort(address)));
			}
			next.delete("");
			if (next.size == 0) throw new Error("empty list");
			exits = next;
			lastRefresh = Date.now();
			logger.info(`refreshTorExits - ${exits.size} Tor exit addresses loaded`);
		} catch (error) {
			logger.warn(`refreshTorExits - Could not refresh the Tor exit list, keeping ${exits.size} addresses: ${error}`);
		} finally {
			refreshing = null;
		}
	})();
	return refreshing;
};

/**
 * Loads the list now and keeps it fresh every hour. Safe to call more than once.
 */
const startTorExitList = (): void => {
	if (timer) return;
	refreshTorExits().catch(() => undefined);
	timer = setInterval(() => { refreshTorExits().catch(() => undefined); }, REFRESH_MS);
	timer.unref();
};

/**
 * Whether the address is a Tor exit. Before the first load answers false: the
 * caller then treats it as a normal address, which is what happened before
 * this list existed.
 */
const isTorExit = (ip: string): boolean => {
	if (!timer) startTorExitList();
	return exits.has(normalizeIp(ip));
};

const torExitListAge = (): number => lastRefresh == 0 ? -1 : Date.now() - lastRefresh;

export { startTorExitList, refreshTorExits, isTorExit, torExitListAge, normalizeIp };
