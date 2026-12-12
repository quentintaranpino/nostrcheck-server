import path from "path";

import { dbMultiSelect } from "./database/core.js";
import { logger } from "./logger.js";
import { initRedis } from "./redis/client.js";
import { cloudflarePurgeUrls, getPurgeDomains } from "./security/cloudflare.js";
import { thumbnailWidths } from "./storage/local.js";

const redisCore = await initRedis(0, false);

/**
 * Where a stopped file is still cached: the per-file serve flag in Redis and, with
 * the Cloudflare integration, the edge. Both are dropped here, so a ban, delete or
 * deactivation can't clear one and forget the other.
 */

interface ServedFile {
	filename: string;
	hash?: string | null;
	original_hash?: string | null;
	pubkey?: string | null;
	mimetype?: string | null;
}

// With purge the edge keeps blobs this long; a ban or delete purges them.
const CDN_PURGEABLE_TTL = 30 * 24 * 60 * 60;
const HEX64 = /^[a-f0-9]{64}$/;
// What the root route (/<sha256>.ext) accepts.
const ROOT_NAME = /^[a-f0-9]{64}(\.[a-zA-Z0-9._-]{1,15})?$/;
const IMAGE_EXTENSIONS = ["jpg", "jpeg", "png", "webp", "gif", "avif", "bmp", "tif", "tiff"];
const LOOKUP_CHUNK = 500;

/**
 * CDN-Cache-Control for a blob.
 * @param configured - media.cdnCacheSeconds of the tenant.
 * @param purgeReady - Whether the edge of this hostname can be purged.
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
 * Every URL under which Cloudflare may hold a file in one domain: the hash routes
 * (/<sha256>[.ext]), /media and /api/v2/media with and without the owner, the
 * cdn.<domain> host (nginx maps its root to /api/v2/media) and the grid thumbnails.
 * Other query strings (?nc=...) are separate cache entries and can't be listed.
 * @param file - The mediafiles row.
 * @param domain - Served domain, without cdn.
 * @param owners - Pubkey of the row and its username, if registered.
 */
const blobUrlVariants = (file: ServedFile, domain: string, owners: string[]): string[] => {

	const filename = String(file.filename || "");
	if (filename == "" || domain == "") return [];
	const ext = path.extname(filename);
	const stem = ext ? filename.slice(0, -ext.length) : filename;

	const hashes = [file.hash, file.original_hash, stem].map(h => String(h || "").toLowerCase()).filter(h => HEX64.test(h));
	const names = [...new Set([filename, ...hashes, ...(ext ? hashes.map(h => h + ext) : [])])];
	// With an owner the lookup is by filename or upload hash only.
	const scopedNames = [...new Set([filename, String(file.original_hash || "")].filter(n => n != ""))];

	const urls: string[] = [];
	for (const name of names) {
		if (ROOT_NAME.test(name)) urls.push(`https://${domain}/${name}`);
		urls.push(`https://${domain}/media/${name}`, `https://${domain}/api/v2/media/${name}`, `https://cdn.${domain}/${name}`);
	}
	for (const owner of owners.filter(o => o != "")) {
		for (const name of scopedNames) {
			urls.push(`https://${domain}/media/${owner}/${name}`, `https://${domain}/api/v2/media/${owner}/${name}`, `https://cdn.${domain}/${owner}/${name}`);
			if (HEX64.test(owner) && ROOT_NAME.test(name)) urls.push(`https://${domain}/${owner}/${name}`);
		}
	}

	// Thumbnails hang off the URLs the server hands out (getFileUrl).
	const mimetype = String(file.mimetype || "");
	const isImage = mimetype != "" ? mimetype.startsWith("image/") : IMAGE_EXTENSIONS.includes(ext.slice(1).toLowerCase());
	if (isImage) {
		const bases = [`https://${domain}/${filename}`, `https://cdn.${domain}/${filename}`];
		if (file.pubkey) bases.push(`https://${domain}/media/${file.pubkey}/${filename}`, `https://cdn.${domain}/${file.pubkey}/${filename}`);
		for (const base of bases) {
			for (const width of thumbnailWidths) urls.push(`${base}?w=${width}`);
		}
	}

	return [...new Set(urls)];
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

// Legacy URLs carry the username instead of the pubkey (/media/<username>/<file>).
const getUsernames = async (pubkeys: string[]): Promise<Map<string, string>> => {
	const usernames = new Map<string, string>();
	for (let i = 0; i < pubkeys.length; i += LOOKUP_CHUNK) {
		const chunk = pubkeys.slice(i, i + LOOKUP_CHUNK);
		const rows = await dbMultiSelect(["hex", "username"], "registered", `hex IN (${chunk.map(() => "?").join(",")})`, chunk, false);
		for (const row of rows) if (row.username) usernames.set(String(row.hex), String(row.username));
	}
	return usernames;
};

/**
 * Purges every URL variant of these files from Cloudflare, in every domain whose
 * zone can be purged. Never throws.
 */
const purgeCdnCopies = async (files: ServedFile[]): Promise<number> => {
	try {
		const domains = getPurgeDomains();
		if (domains.length == 0 || files.length == 0) return 0;
		const rows = await resolveServedFiles(files);
		const pubkeys = [...new Set(rows.map(row => String(row.pubkey || "")).filter(p => p != ""))];
		const usernames = await getUsernames(pubkeys);
		const urls: string[] = [];
		for (const row of rows) {
			const owners = row.pubkey ? [String(row.pubkey), usernames.get(String(row.pubkey)) || ""] : [];
			for (const domain of domains) urls.push(...blobUrlVariants(row, domain, owners));
		}
		const unique = [...new Set(urls)];
		cloudflarePurgeUrls(unique);
		logger.debug(`purgeCdnCopies - ${unique.length} URL(s) of ${rows.length} file(s) queued for the Cloudflare purge`);
		return unique.length;
	} catch (error) {
		logger.error(`purgeCdnCopies - Cannot queue the Cloudflare purge: ${error}`);
		return 0;
	}
};

/**
 * Drops the cached copies of files that stopped being servable (banned, deleted,
 * deactivated, held): the serve flag in Redis now, the Cloudflare edge in the
 * background. Never throws.
 * @param files - Filenames, or rows when they are known (a deleted row can't be read back).
 * @param localCache - false skips the Redis scan, for very large sets.
 */
const purgeServedFiles = async (files: (string | ServedFile)[], localCache: boolean = true): Promise<void> => {
	const entries = files.map(file => typeof file == "string" ? { filename: file } : file).filter(file => !!file && String(file.filename || "") != "");
	if (entries.length == 0) return;
	if (localCache) {
		try {
			await redisCore.delByFilenames([...new Set(entries.map(file => String(file.filename)))]);
		} catch (error) {
			logger.error(`purgeServedFiles - Serve cache purge failed: ${error}`);
		}
	}
	// A Cloudflare round trip must not hold a ban or a delete.
	if (getPurgeDomains().length > 0) void purgeCdnCopies(entries);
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

export type { ServedFile };
export { CDN_PURGEABLE_TTL, cdnCacheValue, blobUrlVariants, purgeCdnCopies, purgeServedFiles, purgeUnservableByIds };
