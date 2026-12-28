import dns from "dns";
import { isIP } from "net";
import { logger } from "../logger.js";


/**
 * Returns true if a given IPv4 address points to a private/internal range
 * that should never be the target of an outbound fetch from this server.
 *
 * Covers loopback, RFC1918, link-local (AWS / GCP / Azure metadata at
 * 169.254.169.254), CGNAT and multicast. Not exhaustive but covers the
 * well-known SSRF targets.
 */
const isPrivateIPv4 = (ip: string): boolean => {
	const parts = ip.split(".").map(Number);
	if (parts.length != 4 || parts.some(n => isNaN(n))) return true;
	const [a, b] = parts;

	if (a == 0) return true;                       // "this host" 0.0.0.0/8
	if (a == 127) return true;                     // loopback 127.0.0.0/8
	if (a == 10) return true;                      // RFC1918
	if (a == 172 && b >= 16 && b <= 31) return true;  // RFC1918
	if (a == 192 && b == 168) return true;         // RFC1918
	if (a == 169 && b == 254) return true;         // link-local + cloud metadata
	if (a == 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
	if (a >= 224) return true;                     // multicast + reserved

	return false;
};

// The eight 16-bit groups of an IPv6 address (`::` expanded, a trailing dotted
// IPv4 turned into two groups), or null when it isn't one.
const expandIPv6 = (ip: string): number[] | null => {
	let value = ip.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
	if (isIP(value) != 6) return null;
	const dotted = value.match(/(\d+\.\d+\.\d+\.\d+)$/);
	if (dotted) {
		const [a, b, c, d] = dotted[1].split(".").map(Number);
		value = value.substring(0, value.length - dotted[1].length) + ((a << 8) | b).toString(16) + ":" + ((c << 8) | d).toString(16);
	}
	const [head, tail] = value.includes("::") ? value.split("::") : [value, null];
	const headGroups = head ? head.split(":") : [];
	const tailGroups = tail ? tail.split(":") : [];
	const fill = tail === null ? [] : new Array(8 - headGroups.length - tailGroups.length).fill("0");
	const groups = [...headGroups, ...fill, ...tailGroups].map(group => parseInt(group, 16));
	return groups.length == 8 && groups.every(group => Number.isInteger(group)) ? groups : null;
};

// IPv4 address carried in two IPv6 groups.
const groupsToIPv4 = (high: number, low: number): string => `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;

/**
 * Returns true if a given IPv6 address points to a private/internal range.
 * Handles loopback, unspecified, link-local, unique local, multicast, and every
 * form that carries an IPv4 address (mapped ::ffff:0:0/96, compatible ::/96,
 * NAT64 64:ff9b::/96, 6to4 2002::/16, Teredo 2001::/32), whose IPv4 part is
 * checked with isPrivateIPv4. Unparseable input counts as private.
 */
const isPrivateIPv6 = (ip: string): boolean => {
	const g = expandIPv6(ip);
	if (g == null) return true;

	const zeros = (from: number, to: number) => g.slice(from, to).every(group => group == 0);

	if (zeros(0, 8)) return true;                                   // unspecified ::
	if (zeros(0, 7) && g[7] == 1) return true;                      // loopback ::1
	if ((g[0] & 0xffc0) == 0xfe80) return true;                     // link-local fe80::/10
	if ((g[0] & 0xfe00) == 0xfc00) return true;                     // unique local fc00::/7
	if ((g[0] & 0xff00) == 0xff00) return true;                     // multicast ff00::/8
	if (g[0] == 0x0100 && zeros(1, 4)) return true;                 // discard-only 100::/64

	// Forms with an IPv4 address inside: the IPv4 decides.
	if (zeros(0, 5) && g[5] == 0xffff) return isPrivateIPv4(groupsToIPv4(g[6], g[7]));               // mapped
	if (zeros(0, 6)) return isPrivateIPv4(groupsToIPv4(g[6], g[7]));                                 // compatible
	if (g[0] == 0x64 && g[1] == 0xff9b && zeros(2, 6)) return isPrivateIPv4(groupsToIPv4(g[6], g[7])); // NAT64
	if (g[0] == 0x2002) return isPrivateIPv4(groupsToIPv4(g[1], g[2]));                              // 6to4
	if (g[0] == 0x2001 && g[1] == 0) return isPrivateIPv4(groupsToIPv4(g[6] ^ 0xffff, g[7] ^ 0xffff)); // Teredo client

	return false;
};

/**
 * Returns true if the given URL is safe to fetch from this server.
 *
 * Rejects:
 *  - Non http(s) schemes (file://, gopher://, etc.).
 *  - URL literals that already point to a private/internal IP.
 *  - Hostnames that resolve (via DNS) to any private/internal IP.
 *
 * Note: this does not block DNS rebinding attacks where the resolver
 * returns a public IP first and a private one on the second lookup
 * during the actual fetch. A future hardening step would pin the
 * resolved IP for the fetch itself.
 */
const isPublicUrl = async (rawUrl: string): Promise<boolean> => {

	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		logger.debug(`isPublicUrl - Invalid URL: ${rawUrl}`);
		return false;
	}

	if (parsed.protocol != "http:" && parsed.protocol != "https:") {
		logger.debug(`isPublicUrl - Rejected non http(s) scheme: ${parsed.protocol} | ${rawUrl}`);
		return false;
	}

	const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
	if (hostname == "" || hostname == null) {
		logger.debug(`isPublicUrl - Empty hostname: ${rawUrl}`);
		return false;
	}

	// If the hostname is already an IP literal, check it directly.
	const ipVersion = isIP(hostname);
	if (ipVersion == 4) {
		if (isPrivateIPv4(hostname)) {
			logger.debug(`isPublicUrl - Refused private IPv4 literal: ${hostname}`);
			return false;
		}
		return true;
	}
	if (ipVersion == 6) {
		if (isPrivateIPv6(hostname)) {
			logger.debug(`isPublicUrl - Refused private IPv6 literal: ${hostname}`);
			return false;
		}
		return true;
	}

	// Otherwise resolve DNS to all addresses and reject if any is private.
	try {
		const addresses = await dns.promises.lookup(hostname, { all: true });
		for (const { address, family } of addresses) {
			const priv = family == 4 ? isPrivateIPv4(address) : isPrivateIPv6(address);
			if (priv) {
				logger.debug(`isPublicUrl - Hostname ${hostname} resolves to private ${address}`);
				return false;
			}
		}
		return true;
	} catch (error) {
		logger.debug(`isPublicUrl - DNS lookup failed for ${hostname}: ${error}`);
		return false;
	}
};

export { isPublicUrl, isPrivateIPv4, isPrivateIPv6 };
