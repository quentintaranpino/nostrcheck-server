import path from "path";

import { dbMultiSelect } from "./database/core.js";
import { logger } from "./logger.js";
import { getConfig } from "./config/core.js";
import { initRedis } from "./redis/client.js";
import { getPurgeDomains, queueCloudflarePurge, PurgePriority } from "./security/cfpurge.js";
import { thumbnailWidths, thumbnailHeights } from "./storage/local.js";
import { HEX64 } from "../interfaces/nostr.js";

const redisCore = await initRedis(0, false);

/**
 * Where a stopped file is still cached: the per-file serve flag in Redis and, with
 * the Cloudflare integration, the edge. Both are dropped here, so a ban, delete or
 * deactivation can't clear one and forget the other.
 *
 * Only the URL forms the purge covers get the long edge cache (isPurgedForm plus
 * the name check in getMediabyURL); any other way to reach a file keeps the short
 * one, so nothing the purge can't reach stays at the edge for a month.
 */

interface ServedFile {
	filename: string;
	hash?: string | null;
	original_hash?: string | null;
	pubkey?: string | null;
	mimetype?: string | null;
}

interface PurgeOptions {
	// false skips the Redis scan, for very large sets.
	localCache?: boolean;
	priority?: PurgePriority;
	// CSAM: the hash URLs go before everything else.
	csam?: boolean;
}

// With purge the edge keeps blobs this long; a ban or delete purges them.
const CDN_PURGEABLE_TTL = 30 * 24 * 60 * 60;
// What the root route (/<sha256>.ext) takes, lowercase only: the purge sends lowercase.
const ROOT_NAME = /^[a-f0-9]{64}(\.[a-zA-Z0-9._-]{1,15})?$/;
// Files with thumbnails: pictures, and a frame of the videos.
const THUMB_EXTENSIONS = ["jpg", "jpeg", "png", "webp", "gif", "avif", "bmp", "tif", "tiff", "mp4", "mov", "webm"];
const LOOKUP_CHUNK = 500;

/**
 * CDN-Cache-Control for a blob.
 * @param configured - media.cdnCacheSeconds of the tenant.
 * @param purgeReady - Whether this URL is purged on ban or delete in this hostname's zone.
 * @returns The header value: the configured TTL, raised to 30 days only when purge works.
 */
const cdnCacheValue = (configured: unknown, purgeReady: boolean): string => {
	const seconds = Number(configured);
	const ttl = Number.isFinite(seconds) && seconds >= 0 ? Math.floor(seconds) : 3600;
	if (ttl == 0) return "public, max-age=31536000, immutable";
	if (purgeReady && ttl < CDN_PURGEABLE_TTL) return `public, max-age=${CDN_PURGEABLE_TTL}`;
	return `public, max-age=${ttl}`;
};

/**
 * The names the purge sends for a file: without an owner the stored name, the served
 * and upload hashes, bare and with the stored extension; with an owner (the pubkey)
 * what that lookup takes, the stored name and the upload hash.
 * @param file - The mediafiles row.
 * @param scoped - Names for /<pubkey>/<name> URLs.
 */
const purgedNames = (file: ServedFile, scoped: boolean): string[] => {
	const filename = String(file.filename || "");
	if (filename == "") return [];
	if (scoped) return [...new Set([filename, String(file.original_hash || "")].filter(n => n != ""))];
	const ext = path.extname(filename);
	const stem = ext ? filename.slice(0, -ext.length) : filename;
	const hashes = [file.hash, file.original_hash, stem].map(h => String(h || "").toLowerCase()).filter(h => HEX64.test(h));
	return [...new Set([filename, ...hashes, ...(ext ? hashes.map(h => h + ext) : [])])];
};

/**
 * Whether a request reaches the file through a URL form the purge sends: no query
 * string; on the main host /<sha256>[.ext], /<pubkey>/<sha256>[.ext] or
 * /media/<pubkey>/<name>; on cdn.<domain> /<name> or /<pubkey>/<name> (nginx maps
 * them to /api/v2/media/...). Usernames, /api/... and /media/<name> are left out.
 * @param hostname - The request hostname.
 * @param requestPath - req.path, as Express sees it.
 * @param originalUrl - req.originalUrl, for the query string.
 */
const isPurgedForm = (hostname: string, requestPath: string, originalUrl: string): boolean => {
	if (String(originalUrl || "").includes("?")) return false;
	const isCdn = String(hostname || "").toLowerCase().startsWith("cdn.");
	let segments = String(requestPath || "").split("/").filter(s => s != "");
	let viaMedia = false;
	if (isCdn) {
		if (segments[0] != "api" || segments[2] != "media") return false;
		segments = segments.slice(3);
	} else if (segments[0] == "media") {
		if (segments.length != 3) return false;
		segments = segments.slice(1);
		viaMedia = true;
	} else if (segments[0] == "api") {
		return false;
	}
	if (segments.length == 1) return isCdn || ROOT_NAME.test(segments[0]);
	if (segments.length == 2) return HEX64.test(segments[0]) && (isCdn || viaMedia || ROOT_NAME.test(segments[1]));
	return false;
};

/**
 * Every URL isPurgedForm accepts for a file in one domain, plus the grid thumbnails
 * of the URLs the server hands out there (getFileUrl). The hash routes come apart:
 * they are what clients use most, and go first for CSAM.
 * @param file - The mediafiles row.
 * @param domain - Served domain, without cdn.
 * @param useCdnPrefix - media.useCDNPrefix of the domain: which host thumbnails hang off.
 */
const blobUrlVariants = (file: ServedFile, domain: string, useCdnPrefix: boolean = false): { hash: string[], rest: string[] } => {

	const filename = String(file.filename || "");
	if (filename == "" || domain == "") return { hash: [], rest: [] };

	const hash: string[] = [];
	for (const name of purgedNames(file, false)) {
		if (ROOT_NAME.test(name)) hash.push(`https://${domain}/${name}`);
		hash.push(`https://cdn.${domain}/${name}`);
	}

	const rest: string[] = [];
	const owner = String(file.pubkey || "");
	if (HEX64.test(owner)) {
		for (const name of purgedNames(file, true)) {
			rest.push(`https://${domain}/media/${owner}/${name}`, `https://cdn.${domain}/${owner}/${name}`);
			if (ROOT_NAME.test(name)) rest.push(`https://${domain}/${owner}/${name}`);
		}
	}

	const mimetype = String(file.mimetype || "");
	const hasThumbs = mimetype != "" ? /^(image|video)\//.test(mimetype) : THUMB_EXTENSIONS.includes(path.extname(filename).slice(1).toLowerCase());
	if (hasThumbs) {
		const bases = useCdnPrefix ? [`https://cdn.${domain}/${filename}`] : [`https://${domain}/${filename}`];
		if (HEX64.test(owner)) bases.push(useCdnPrefix ? `https://cdn.${domain}/${owner}/${filename}` : `https://${domain}/media/${owner}/${filename}`);
		for (const base of bases) {
			for (const width of thumbnailWidths) rest.push(`${base}?w=${width}`);
			for (const height of thumbnailHeights) rest.push(`${base}?h=${height}`);
		}
	}

	const hashSet = new Set(hash);
	return { hash: [...hashSet], rest: [...new Set(rest)].filter(url => !hashSet.has(url)) };
};

// Rows given by filename only are read back, one entry per row (each uploader is an owner).
const resolveServedFiles = async (files: ServedFile[]): Promise<ServedFile[]> => {
	const known = files.filter(file => file.pubkey !== undefined);
	const names = [...new Set(files.filter(file => file.pubkey === undefined).map(file => file.filename))];
	const resolved: ServedFile[] = [...known];
	for (let i = 0; i < names.length; i += LOOKUP_CHUNK) {
		const chunk = names.slice(i, i + LOOKUP_CHUNK);
		const rows = await dbMultiSelect(["filename", "hash", "original_hash", "pubkey", "mimetype"], "mediafiles", `filename IN (${chunk.map(() => "?").join(",")})`, chunk, false);
		const found = new Set(rows.map((row: any) => String(row.filename)));
		resolved.push(...rows);
		// Gone already: the name itself is still worth purging.
		for (const name of chunk) if (!found.has(name)) resolved.push({ filename: name, pubkey: null });
	}
	return resolved;
};

/**
 * Queues every purged URL of these files, in every domain whose zone can be purged.
 * Never throws.
 * @returns The number of URLs queued.
 */
const purgeCdnCopies = async (files: ServedFile[], priority: PurgePriority = 2, csam: boolean = false): Promise<number> => {
	try {
		const domains = getPurgeDomains();
		if (domains.length == 0 || files.length == 0) return 0;
		const rows = await resolveServedFiles(files);
		const hash: string[] = [];
		const rest: string[] = [];
		for (const domain of domains) {
			const useCdnPrefix = getConfig(domain, ["media", "useCDNPrefix"]) == true;
			for (const row of rows) {
				const urls = blobUrlVariants(row, domain, useCdnPrefix);
				hash.push(...urls.hash);
				rest.push(...urls.rest);
			}
		}
		const hashUrls = [...new Set(hash)];
		const restUrls = [...new Set(rest)];
		if (csam) {
			await queueCloudflarePurge(hashUrls, 0);
			await queueCloudflarePurge(restUrls, priority < 1 ? priority : 1);
		} else {
			await queueCloudflarePurge([...hashUrls, ...restUrls], priority);
		}
		logger.debug(`purgeCdnCopies - ${hashUrls.length + restUrls.length} URL(s) of ${rows.length} file(s) queued for the Cloudflare purge`);
		return hashUrls.length + restUrls.length;
	} catch (error) {
		logger.error(`purgeCdnCopies - Cannot queue the Cloudflare purge of ${files.length} file(s): ${error}`);
		return 0;
	}
};

/**
 * Drops the cached copies of files that stopped being servable (banned, deleted,
 * deactivated, held): the serve flag in Redis first, then the Cloudflare edge,
 * queued durably. Never throws.
 * @param files - Filenames, or rows when they are known (a deleted row can't be read back).
 * @param options - localCache, priority (0 CSAM hash URLs, 1 bans, 2 the rest), csam.
 */
const purgeServedFiles = async (files: (string | ServedFile)[], options: PurgeOptions = {}): Promise<void> => {
	const entries = files.map(file => typeof file == "string" ? { filename: file } : file).filter(file => !!file && String(file.filename || "") != "");
	if (entries.length == 0) return;
	if (options.localCache !== false) {
		try {
			await redisCore.delByFilenames([...new Set(entries.map(file => String(file.filename)))]);
		} catch (error) {
			logger.error(`purgeServedFiles - Serve cache purge failed: ${error}`);
		}
	}
	if (getPurgeDomains().length > 0) await purgeCdnCopies(entries, options.priority ?? 2, options.csam == true);
};

/**
 * Purges the files among these rows that can no longer be served: inactive, or
 * held and not reviewed. For field changes (active, held, checked) made by id.
 * @param ids - mediafiles ids.
 */
const purgeUnservableByIds = async (ids: (number | string)[]): Promise<void> => {
	try {
		const list = [...new Set(ids.map(id => Number(id)).filter(id => Number.isInteger(id) && id > 0))];
		const rows: ServedFile[] = [];
		for (let i = 0; i < list.length; i += LOOKUP_CHUNK) {
			const chunk = list.slice(i, i + LOOKUP_CHUNK);
			rows.push(...await dbMultiSelect(["filename", "hash", "original_hash", "pubkey", "mimetype"], "mediafiles",
				`id IN (${chunk.map(() => "?").join(",")}) AND (active <> '1' OR (held = '1' AND checked <> '1'))`, chunk, false));
		}
		await purgeServedFiles(rows);
	} catch (error) {
		logger.error(`purgeUnservableByIds - Cannot purge ${ids.length} file(s): ${error}`);
	}
};

export type { ServedFile, PurgeOptions };
export { CDN_PURGEABLE_TTL, cdnCacheValue, purgedNames, isPurgedForm, blobUrlVariants, purgeCdnCopies, purgeServedFiles, purgeUnservableByIds };
