// https://github.com/hzrd149/blossom/blob/master/buds/04.md

import dns from "dns";
import http from "http";
import https from "https";
import { isIP, LookupFunction } from "net";
import { Readable } from "stream";
import { logger } from "../logger.js";
import { isPrivateIPv4, isPrivateIPv6 } from "../security/urls.js";

const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 30000;
const REFUSED_TARGET = "EREFUSEDTARGET";

type MirrorResult =
	| { status: "success", file: Express.Multer.File }
	| { status: "invalid" | "unreachable" | "too_large", message: string }
	// probe: the url itself names an internal address, instead of a domain that leads to one.
	| { status: "refused", message: string, probe: boolean };

const REFUSED_MESSAGE = "Mirror source is on a private address, it must be reachable from the internet";

const isPrivateAddress = (address: string, family: number): boolean =>
	family == 6 ? isPrivateIPv6(address) : isPrivateIPv4(address);

// Resolver for the outbound socket. Every address the name resolves to must be public and
// the connection goes to one of them, so the check covers the address actually dialled:
// a second resolution (DNS rebinding) can't swap an internal one in after a first check.
const publicLookup: LookupFunction = (hostname, options, callback) => {
	dns.lookup(hostname, { all: true, family: options?.family || 0 }, (err, addresses) => {
		if (err) return callback(err, "", 0);
		if (addresses.length == 0 || addresses.some(a => isPrivateAddress(a.address, a.family))) {
			return callback(Object.assign(new Error(`${hostname} resolves to a private address`), { code: REFUSED_TARGET }), "", 0);
		}
		if (options?.all) return callback(null, addresses);
		callback(null, addresses[0].address, addresses[0].family);
	});
};

// One GET, no redirects followed: the caller checks every hop.
const requestOnce = (url: URL, signal?: AbortSignal): Promise<http.IncomingMessage> => new Promise((resolve, reject) => {
	const client = url.protocol == "https:" ? https : http;
	const request = client.get(url, { lookup: publicLookup, timeout: FETCH_TIMEOUT_MS, signal, headers: { "Accept": "*/*", "User-Agent": "nostrcheck-server" } }, resolve);
	request.on("timeout", () => request.destroy(new Error("Timeout")));
	request.on("error", reject);
});

/**
 * Downloads a remote blob for mirroring (BUD-04 /mirror, BUD-13 POST /<sha256>).
 * Only http(s); every hop, redirects included (at most 5), must land on a public
 * address, checked on the address the socket connects to. The body is capped at
 * maxBytes, by Content-Length first and while streaming after.
 *
 * @param url - The source URL.
 * @param maxBytes - Largest blob accepted, in bytes.
 * @param signal - Overall deadline shared by every source and hop of the request.
 * @returns The downloaded file, or why it couldn't be: invalid (400), refused (400,
 * private target), too_large (413) or unreachable (502).
 */
const mirrorFile = async (url: string, maxBytes: number, signal?: AbortSignal): Promise<MirrorResult> => {

	let current: URL;
	try {
		current = new URL(url);
	} catch {
		return { status: "invalid", message: "Invalid url" };
	}
	if (current.protocol != "http:" && current.protocol != "https:") {
		return { status: "invalid", message: "Only http and https urls can be mirrored" };
	}

	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {

		if (signal?.aborted) return { status: "unreachable", message: "Mirror timed out" };

		// IP literals never reach the resolver: check them here.
		const host = current.hostname.replace(/^\[|\]$/g, "");
		const literal = isIP(host);
		if (literal != 0 && isPrivateAddress(host, literal)) {
			logger.debug(`mirrorFile - Refused private target: ${current.href}`);
			return { status: "refused", message: REFUSED_MESSAGE, probe: true };
		}

		let response: http.IncomingMessage;
		try {
			response = await requestOnce(current, signal);
		} catch (err: any) {
			if (err?.code == REFUSED_TARGET) {
				logger.debug(`mirrorFile - Refused private target: ${current.href}`);
				return { status: "refused", message: REFUSED_MESSAGE, probe: /^(.+\.)?localhost\.?$/i.test(host) };
			}
			logger.info(`mirrorFile - Unable to fetch ${current.href}: ${err?.message || err}`);
			return { status: "unreachable", message: "Mirror target unreachable" };
		}

		const statusCode = response.statusCode || 0;

		// Redirect: the next hop goes through the same checks.
		if (statusCode >= 300 && statusCode < 400 && response.headers.location) {
			response.resume();
			try {
				current = new URL(response.headers.location, current);
			} catch {
				return { status: "unreachable", message: "Mirror target sent an invalid redirect" };
			}
			if (current.protocol != "http:" && current.protocol != "https:") {
				return { status: "unreachable", message: "Mirror target redirected outside http(s)" };
			}
			continue;
		}

		if (statusCode != 200) {
			response.resume();
			logger.info(`mirrorFile - ${current.href} answered ${statusCode}`);
			return { status: "unreachable", message: `Mirror target answered ${statusCode}` };
		}

		const declaredLength = Number(response.headers["content-length"]);
		if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
			response.destroy();
			return { status: "too_large", message: "Mirrored blob exceeds the server size limit" };
		}

		const chunks: Buffer[] = [];
		let total = 0;
		try {
			for await (const chunk of response) {
				total += chunk.length;
				if (total > maxBytes) {
					response.destroy();
					return { status: "too_large", message: "Mirrored blob exceeds the server size limit" };
				}
				chunks.push(chunk);
			}
		} catch (err) {
			logger.info(`mirrorFile - Download of ${current.href} failed: ${err}`);
			return { status: "unreachable", message: "Mirror target unreachable" };
		}

		const buffer = Buffer.concat(chunks);
		const filename = current.pathname.split('/').pop() || '';
		const file: Express.Multer.File = {
			fieldname: 'file',
			originalname: filename,
			encoding: 'binary',
			mimetype: (response.headers["content-type"] || "application/octet-stream").split(";")[0].trim(),
			buffer: buffer,
			size: buffer.length,
			stream: Readable.from(buffer),
			destination: '',
			filename: filename,
			path: '',
		};

		logger.info(`mirrorFile - File mirrored: ${filename} from url: ${current.href}`);
		return { status: "success", file };
	}

	return { status: "unreachable", message: "Too many redirects" };
};

export { mirrorFile };
