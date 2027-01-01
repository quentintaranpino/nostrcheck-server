import { ResultMessagev2 } from "../../interfaces/server.js";
import { dbInsert, dbMultiSelect, dbUpdate } from "../database/core.js";
import { logger } from "../logger.js";
import { getConfig, isModuleEnabled } from "../config/core.js";
import { initRedis } from "../redis/client.js";
import { logAuditEvent } from "../audit/core.js";
import { deleteFile } from "../storage/core.js";
import { dropPreview } from "../moderation/preview.js";
import { cloudflareBanIp, cloudflareUnbanIp } from "./cloudflare.js";
import { getPurgeDomains } from "./cfpurge.js";
import { purgeServedFiles } from "../servecache.js";
import { setRelayEventBan, setRelayPubkeyBan } from "../relay/bans.js";
import { limitedBy } from "./net.js";
import { clearAddressCache } from "../nostr/NIP05.js";
import { clearLightningCache } from "../lightning.js";
import { forgetBanned } from "../backup/core.js";

const redisCore = await initRedis(0, false);

// Ban keys are a cache of the `banned` table, not the source of truth.
// Without TTL they grow forever in Redis — give them a finite lifetime so
// expired or rotated entries can't pile up. The periodic reload from DB
// re-populates them when needed.
const BAN_KEY_TTL = 7 * 24 * 60 * 60; // 7 days

// Whoever is banned for one of these takes their files away from everybody who has the same ones.
// For anything else only their own copies go. Kept apart under banned:uploads:<hex>.
const FILES_TOO = ["CSAM", "ILLEGAL"];

// The address changes by itself inside its /64: the ban goes for all of it.
const ipKeys = (ip: string): string[] => [...new Set([ip, limitedBy(ip)])];

// The addresses of a banned key stop answering at once, and come back with it.
const forgetAddresses = async (hex: string): Promise<void> => {
    try {
        await clearAddressCache(await dbMultiSelect(["username", "domain"], "registered", "hex = ?", [hex], false));
        await clearLightningCache(hex);
    } catch (error) {
        logger.error(`forgetAddresses - ${hex}: ${error}`);
    }
};

// purgeLater: filenames of banned files the caller purges itself (purgeServedFiles), in
// one pass for a whole batch (one SCAN per file made a 200 file ban stall every request).
const manageEntity = async (originId: number, originTable: string, action: "ban" | "unban", reason?: string, actor?: string, source?: string, category?: string, purgeLater?: string[]): Promise<ResultMessagev2> => {

    if (!isModuleEnabled("security", ""))  return { status: "error", message: "Security module is not enabled" };

    // A ban needs a category, which is the closed set the admin dialog offers.
    // Before the category column that requirement fell on `reason`, and free text
    // produced 32 spellings for five real categories. `reason` is now an optional
    // comment, so callers that only send one still work.
    if (originId == 0 || originId == null || originTable == "" || originTable == null ||
        (action === "ban" && (!category || category === "") && (!reason || reason === ""))) {
        return { status: "error", message: "Invalid parameters" };
    }

    const whereFields = [];
    let keyField = "";

    switch (originTable) {
        case "registered":
        case "pubkeys":
            whereFields.push("hex");
            keyField = "hex";
            break;
    
        case "mediafiles":
            whereFields.push("original_hash", "id", "filename");
            keyField = "original_hash";
            break;
    
        case "ips":
            whereFields.push("ip");
            keyField = "ip";
            break;

        case "events":
            whereFields.push("event_id");
            keyField = "event_id";
            break;
    
        case "banned": {
            const result = await dbMultiSelect(["originid", "origintable"], "banned", "id = ?", [originId], true) as any;
            if (!result || result.length === 0) {
                return { status: "error", message: "Record not found" };
            }
            return manageEntity(result[0].originid, result[0].origintable, action, reason, actor, source, category);
        }
        default: {
            return { status: "error", message: "Invalid table name" };
        }
    }

    const result = await dbMultiSelect(whereFields, originTable, "id = ?", [originId], true) as any;
    // result is a row list: the old `result.hex` never matched, so this guard never fired.
    if ((originTable == "registered" || originTable == "pubkeys") && result.length > 0 && result[0].hex == getConfig(null, ["server", "pubkey"])) {
        return { status: "error", message: `You can't ${action} the server pubkey` };
    }

    if (result.length == 0) {
        return { status: "error", message: "Record not found" };
    }
    // Every check asks in lower case.
    if (result[0].hex) result[0].hex = String(result[0].hex).toLowerCase();

    // Files from before hashing (2023) have no original_hash: `original_hash = NULL`
    // matches nothing, so they are banned by their own row.
    if (originTable == "mediafiles" && !result[0].original_hash) keyField = "id";

    // Find all records with the same keyField value
    const resultRecords = await dbMultiSelect(["id"], originTable, `${keyField} = ?`, [result[0][keyField]], false);
    if (resultRecords.length > 0) {
        for (const record of resultRecords) {

            const resultBanTable = await dbMultiSelect(["active"], "banned", "originid = ? and origintable = ?", [record.id, originTable], false);

            if (action === "ban") {
                if (resultBanTable.length > 0 && resultBanTable[0].active == 1) { continue; }
                if (resultBanTable.length > 0 && resultBanTable[0].active == 0) {
                    // Re-banning an old row: the category and comment of this
                    // decision replace the ones from the previous ban.
                    const updateResult = await dbUpdate("banned", {"active": "1", "category": category || "", "reason": reason || ""}, ["originid", "origintable"], [record.id, originTable]);
                    if (!updateResult) {
                        return { status: "error", message: "Error setting active ban to record" };
                    }
                    continue;
                }

                const insertResult = await dbInsert("banned", ["originid", "origintable", "createddate", "category", "reason"], [record.id, originTable, Math.floor(Date.now() / 1000), category || "", reason || ""]);
                if (insertResult == 0) {
                    return { status: "error", message: "Error inserting record ban" };
                }
            } else if (action === "unban") {
                if (resultBanTable.length == 0 || (resultBanTable.length > 0 && resultBanTable[0].active == 0)) { continue; }

                const updateResult = await dbUpdate("banned", {"active": "0"}, ["originid", "origintable"], [record.id, originTable]);
                if (!updateResult) {
                    return { status: "error", message: "Error setting inactive ban to record" };
                }
            }
        }

        const redisKeyPrimary = `banned:${originTable}:${originId}`;
        if (action === "ban") {
            if (["mediafiles", "registered", "pubkeys"].includes(originTable)) forgetBanned();
            await redisCore.set(redisKeyPrimary, JSON.stringify("1"), { EX: BAN_KEY_TTL });

            switch (originTable) {
                case "registered":
                case "pubkeys": {
                    setRelayPubkeyBan(result[0].hex, true);
                    // Unregistered pubkeys share the registered key: every pubkey check reads it.
                    const redisKeyHex = `banned:registered:${result[0].hex}`;
                    await redisCore.set(redisKeyHex, JSON.stringify("1"), { EX: BAN_KEY_TTL });
                    if (FILES_TOO.includes(category || "")) await redisCore.set(`banned:uploads:${result[0].hex}`, JSON.stringify("1"), { EX: BAN_KEY_TTL });
                    await forgetAddresses(result[0].hex);
                    // Their files stop being served too (areRowsBanned looks at the uploader),
                    // so they leave the CDN. Not the Redis scan: one per file of a big uploader
                    // would stall, and the second purge pass comes after the serve flag expires.
                    if (getPurgeDomains().length > 0) {
                        const fields = ["filename", "hash", "original_hash", "pubkey", "mimetype"];
                        // With the copies other people have, when those go too.
                        const ownFiles = FILES_TOO.includes(category || "")
                            ? await dbMultiSelect(fields.map(field => `o.${field}`), "mediafiles o", "o.active = '1' AND o.original_hash IN (SELECT original_hash FROM mediafiles WHERE pubkey = ?)", [result[0].hex], false)
                            : await dbMultiSelect(fields, "mediafiles", "pubkey = ? AND active = '1'", [result[0].hex], false);
                        await purgeServedFiles(ownFiles, { localCache: false, priority: 1 });
                    }
                    break;
                }
                case "mediafiles": {
                    if (result[0].original_hash) {
                        const redisKeyHash = `banned:${originTable}:${result[0].original_hash}`;
                        await redisCore.set(redisKeyHash, JSON.stringify("1"), { EX: BAN_KEY_TTL });
                    }

                    // getMediabyURL caches a per-file "servable" flag under `<filename>-<pubkey>`
                    // (plus host-prefixed variants), and a cache hit short-circuits this very ban
                    // check. Drop those keys or the file keeps being served until they expire.
                    const bannedFiles = result[0].original_hash
                        ? await rowsOfBlob(result[0].original_hash, ["filename"])
                        : [{ filename: result[0].filename }];
                    const bannedNames = bannedFiles.map(file => String(file.filename || "")).filter(name => name != "");
                    if (purgeLater) purgeLater.push(...bannedNames);
                    else await purgeServedFiles(bannedNames, { priority: 1, csam: category == "CSAM" });
                    break;
                }
                case "ips": {
                    for (const key of ipKeys(result[0].ip)) await redisCore.set(`banned:${originTable}:${key}`, JSON.stringify("1"), { EX: BAN_KEY_TTL });
                    // Blocked at the edge too when enabled; queued, so a Cloudflare failure can't stop the ban.
                    cloudflareBanIp(result[0].ip);
                    break;
                }
                case "events": {
                    setRelayEventBan(result[0].event_id, true);
                    const redisKeyEvent = `banned:${originTable}:${result[0].event_id}`;
                    await redisCore.set(redisKeyEvent, JSON.stringify("1"), { EX: BAN_KEY_TTL });
                    break;
                }
            }
        } else if (action === "unban") {
            // The reload writes one key per row, not only for the one chosen here.
            await Promise.all([originId, ...resultRecords.map(record => record.id)].map(id => redisCore.del(`banned:${originTable}:${id}`)));

            switch (originTable) {
                case "registered":
                case "pubkeys": {
                    setRelayPubkeyBan(result[0].hex, false);
                    const redisKeyHex = `banned:registered:${result[0].hex}`;
                    await redisCore.del(redisKeyHex);
                    await redisCore.del(`banned:uploads:${result[0].hex}`);
                    await forgetAddresses(result[0].hex);
                    break;
                }
                case "mediafiles": {
                    if (result[0].original_hash) await redisCore.del(`banned:${originTable}:${result[0].original_hash}`);

                    // Same cache as in the ban branch: clear it so the file is servable again at once.
                    const unbannedFiles = result[0].original_hash
                        ? await rowsOfBlob(result[0].original_hash, ["filename"])
                        : [{ filename: result[0].filename }];
                    const unbannedNames = unbannedFiles.map(file => String(file.filename || "")).filter(name => name != "");
                    if (purgeLater) purgeLater.push(...unbannedNames);
                    else await redisCore.delByFilenames(unbannedNames);
                    break;
                }
                case "ips": {
                    for (const key of ipKeys(result[0].ip)) await redisCore.del(`banned:${originTable}:${key}`);
                    cloudflareUnbanIp(result[0].ip);
                    await unbanNeighbours(result[0].ip);
                    break;
                }
                case "events": {
                    setRelayEventBan(result[0].event_id, false);
                    const redisKeyEvent = `banned:${originTable}:${result[0].event_id}`;
                    await redisCore.del(redisKeyEvent);
                    break;
                }
            }
        }

        // Every ban and unban is audited, ips included. Only content bans are
        // notified: the infraction autoban in ips.ts would flood the channel.
        const notifiableBan = originTable == "mediafiles" || originTable == "registered" || originTable == "pubkeys" || originTable == "events";
        await logAuditEvent({
            eventtype: action === "ban" ? "banned" : "unbanned",
            origintable: originTable,
            originid: originId,
            actor: actor,
            source: source,
            pubkey: originTable == "registered" || originTable == "pubkeys" ? result[0].hex || "" : "",
            filehash: originTable == "mediafiles" ? result[0].original_hash || "" : "",
            previous_value: action === "ban" ? "not banned" : "banned",
            new_value: action === "ban" ? "banned" : "not banned",
            action: `${resultRecords.length} row(s) ${action}ned in ${originTable}`,
            reason: reason || "",
            details: {keyfield: keyField, keyvalue: result[0][keyField], rows: resultRecords.length, category: category || ""},
            notify: action === "ban" && notifiableBan,
        });

        return { status: "success", message: `Records with ${keyField} : ${result[0][keyField]} from table ${originTable} ${action}ned successfully` };
    }

    return { status: "error", message: `No records found to ${action}` };
};

/**
 * Bans an entity.
 * @param originId - The ID of the entity to ban.
 * @param originTable - The table where the entity is stored.
 * @param reason - The reason for banning the entity.
 * @param actor - Who ordered the ban: pubkey in hex, or "system". Ends up in the audit log.
 * @param source - Where it came from: admin | user | system | report. Defaults to "system".
 * @returns Promise resolving to a `ResultMessagev2` object.
 * @async
 * @example
 * ```typescript
 * const banResult = await banEntity(1, "registered", "Spamming the network", adminPubkey, "admin");
 * ```
 **/
const banEntity = async (originId: number, originTable: string, reason: string, actor?: string, source?: string, category?: string, purgeLater?: string[]): Promise<ResultMessagev2> => {
    return manageEntity(originId, originTable, "ban", reason, actor, source, category, purgeLater);
};

/**
 * Unbans an entity.
 * @param originId - The ID of the entity to unban.
 * @param originTable - The table where the entity is stored.
 * @param actor - Who ordered the unban: pubkey in hex, or "system". Ends up in the audit log.
 * @param source - Where it came from: admin | user | system. Defaults to "system".
 * @returns Promise resolving to a `ResultMessagev2` object.
 * @async
 * @example
 * ```typescript
 * const unbanResult = await unbanEntity(1, "registered", adminPubkey, "admin");
 * ```
 **/
const unbanEntity = async (originId: number, originTable: string, actor?: string, source?: string, purgeLater?: string[]): Promise<ResultMessagev2> => {
    return manageEntity(originId, originTable, "unban", undefined, actor, source, undefined, purgeLater);
};

// The other banned addresses of the same /64: with any of them left, this one would still be banned.
const unbanNeighbours = async (ip: string): Promise<void> => {
    const network = limitedBy(ip);
    if (network == ip) return;
    const banned = await dbMultiSelect(["b.originid AS id", "t.ip AS ip"], "banned b JOIN ips t ON t.id = b.originid", "b.active = 1 AND b.origintable = 'ips' AND t.ip LIKE '%:%'", [], false);
    for (const row of banned.filter(row => limitedBy(String(row.ip)) == network)) {
        await dbUpdate("banned", { "active": "0" }, ["originid", "origintable"], [row.id, "ips"]);
        await redisCore.del(`banned:ips:${row.id}`);
        await redisCore.del(`banned:ips:${row.ip}`);
        cloudflareUnbanIp(String(row.ip));
        logger.info(`unbanNeighbours - ${row.ip} unbanned with ${ip}, same network`);
    }
};

/**
 * The rows a ban of these bytes reaches: the ones uploaded with that hash, and the ones that
 * hold the same file under another name, as somebody uploaded the converted one as their own.
 */
const rowsOfBlob = async (originalHash: string, fields: string[]): Promise<any[]> => {
	const own = await dbMultiSelect(["hash"], "mediafiles", "original_hash = ?", [originalHash], false);
	const hashes = [...new Set([originalHash, ...own.map(row => String(row.hash || ""))])].filter(hash => /^[a-f0-9]{64}$/i.test(hash));
	const marks = hashes.map(() => "?").join(", ");
	return await dbMultiSelect(fields, "mediafiles", `(original_hash IN (${marks}) OR hash IN (${marks}))`, [...hashes, ...hashes], false);
};

/**
 * Deletes the stored objects of a banned media file, keeping every database row.
 *
 * Bans are resolved by `original_hash` and cover every row that shares it, so
 * deletion follows the same boundary: one hash, every filename it produced,
 * processed variants included. Leaving those behind would keep bytes on disk
 * under an active ban.
 *
 * The rows stay: `mediafiles`, `banned` and the audit trail are the record that
 * the file existed and what was done with it. Only the bytes go.
 *
 * @param originId - Id of any `mediafiles` row of the hash.
 * @param actor - Who ordered it: pubkey in hex, or "system".
 * @param source - admin | user | system | report. Defaults to "admin".
 * @param reason - Free text stored in the audit row.
 * @returns `{status, message, deleted, failed}` with the object counts.
 */
const deleteBannedObjects = async (originId: number, actor?: string, source?: string, reason?: string): Promise<{status: "success" | "error", message: string, deleted: number, failed: number}> => {

	if (!isModuleEnabled("security", "")) return { status: "error", message: "Security module is not enabled", deleted: 0, failed: 0 };

	if (originId == 0 || originId == null) {
		return { status: "error", message: "Invalid parameters", deleted: 0, failed: 0 };
	}

	const originRecord = await dbMultiSelect(["original_hash"], "mediafiles", "id = ?", [originId], true);
	if (originRecord.length == 0 || !originRecord[0].original_hash) {
		return { status: "error", message: "Record not found", deleted: 0, failed: 0 };
	}
	const originalHash = originRecord[0].original_hash;

	// Same query the ban path uses to purge the cache: one hash, every row, every
	// filename. Deleting only the selected row's file leaves processed variants.
	const hashRecords = await rowsOfBlob(originalHash, ["id", "filename"]);
	if (hashRecords.length == 0) {
		return { status: "error", message: "No records found for that hash", deleted: 0, failed: 0 };
	}

	const seenFilenames: string[] = [];
	let deleted = 0;
	let failed = 0;

	for (const record of hashRecords) {
		if (!record.filename || seenFilenames.includes(record.filename)) continue;
		seenFilenames.push(record.filename);

		let removed = false;
		try {
			removed = await deleteFile(record.filename);
		} catch (error) {
			logger.error(`deleteBannedObjects - Cannot delete object: ${record.filename} with error: ${error}`);
			removed = false;
		}

		if (removed == false) {
			// The ban is the protection, deletion is hygiene: a storage failure is
			// logged and the rest of the hash still gets cleaned.
			failed++;
			logger.warn(`deleteBannedObjects - Object not deleted: ${record.filename} | hash: ${originalHash}`);
			continue;
		}

		deleted++;
		await dropPreview(record.filename);
		await logAuditEvent({
			eventtype: "deleted",
			origintable: "mediafiles",
			originid: record.id,
			actor: actor,
			source: source || "admin",
			filehash: originalHash,
			previous_value: record.filename,
			new_value: "deleted from storage",
			action: "object deleted, database record kept",
			reason: reason || "",
			details: {hash: originalHash, filename: record.filename, rows: hashRecords.length},
		});
	}

	logger.info(`deleteBannedObjects - hash: ${originalHash} | deleted: ${deleted} | failed: ${failed}`);

	return {
		status: failed > 0 && deleted == 0 ? "error" : "success",
		message: `${deleted} object(s) deleted, ${failed} failed`,
		deleted: deleted,
		failed: failed,
	};
};

// The reload in flight, shared by every caller that finds the cache empty.
let bannedLoad: Promise<void> | null = null;
// Whether this process has seen the cache filled once. After that an expired
// flag is refreshed in the background instead of holding the request.
let bannedLoadedOnce = false;
// Last time this process saw banned:cache set: checked at most once a second.
let bannedCacheSeenAt = 0;
let bannedRefreshTimer: NodeJS.Timeout | null = null;

/**
 * Reloads the banned keys unless a reload is running here or in another worker.
 * @returns Promise resolving when this process's reload (if any) finished.
 */
const refreshBanned = async (): Promise<void> => {
    if (bannedLoad) return bannedLoad;
    // One worker reloads; the rest keep reading the keys, which live 7 days.
    if (!await redisCore.setNX("banned:reloadlock", "1", 60)) return;
    bannedLoad = loadBannedEntities()
        .then(() => { bannedLoadedOnce = true; })
        .finally(() => { bannedLoad = null; redisCore.del("banned:reloadlock"); });
    try {
        await bannedLoad;
    } catch (error) {
        logger.error(`refreshBanned - Cannot load banned entities: ${error}`);
    }
};

/**
 * Checks if an entity is banned.
 * @param id - The ID of the entity to check.
 * @param table - The table where the entity is stored.
 * @returns Promise resolving to `true` if the entity is banned, otherwise `false`.
 * @async
 * @example
 * ```typescript
 * const isBanned = await isEntityBanned("1", "registered");
 * ```
**/
const isEntityBanned = async (id: string, table: string): Promise<boolean> => {

    if (!isModuleEnabled("security", ""))  return false;

    if (id === "" || table === "") return true;

    await bannedCacheReady();

    const redisKey = `banned:${table}:${id}`;
    if (await isAnyKeyBanned([redisKey])) {
        logger.debug(`isEntityBanned - Content is banned: ${id} | ${table}`);
        return true;
    }

    return false;
};

/**
 * Checks several entities at once: true when at least one is banned. One Redis
 * round trip for all of them, where a blob GET made one per key (the hash, each
 * row's id and hashes, its uploader).
 * @param entities - Ids and their tables. Entries without an id are skipped.
 * @returns Promise resolving to `true` if any entity is banned, otherwise `false`.
 */
const isAnyEntityBanned = async (entities: { id: string | number | null | undefined, table: string }[]): Promise<boolean> => {

    if (!isModuleEnabled("security", ""))  return false;

    const keys = [...new Set(entities
        .filter(entity => entity.id !== null && entity.id !== undefined && String(entity.id) !== "" && entity.table !== "")
        .map(entity => `banned:${entity.table}:${entity.id}`))];
    if (keys.length == 0) return false;

    await bannedCacheReady();

    return await isAnyKeyBanned(keys);
};

// The keys of the last load, for when Redis doesn't answer: banned people would be let in.
let lastKeys: Set<string> = new Set();

const isAnyKeyBanned = async (keys: string[]): Promise<boolean> => {
    const found = await redisCore.countExisting(keys);
    return found === null ? keys.some(key => lastKeys.has(key)) : found > 0;
};

// Makes sure the banned keys are in Redis before they are read.
const bannedCacheReady = async (): Promise<void> => {

    // Refreshed ahead of expiry, so requests don't find the flag gone: when they
    // did, the first one waited for the whole reload (about a second every 200 s,
    // on every blob GET, upload and relay connect).
    if (!bannedRefreshTimer) {
        const period = Math.max(30, (Number(getConfig(null, ["redis", "expireTime"])) || 300) / 2) * 1000;
        bannedRefreshTimer = setInterval(() => { refreshBanned(); }, period);
        bannedRefreshTimer.unref();
    }

    if (Date.now() - bannedCacheSeenAt > 1000) {
        if (await redisCore.get("banned:cache") === null) {
            // Cold start: nothing to answer with yet, wait for the load (shared,
            // one at a time). Later an expired flag is only refreshed behind.
            if (!bannedLoadedOnce) {
                if (!bannedLoad) bannedLoad = loadBannedEntities()
                    .then(() => { bannedLoadedOnce = true; })
                    .finally(() => { bannedLoad = null; });
                try {
                    await bannedLoad;
                } catch (error) {
                    logger.error(`isEntityBanned - Cannot load banned entities: ${error}`);
                }
            } else {
                refreshBanned();
            }
        } else {
            bannedLoadedOnce = true;
            bannedCacheSeenAt = Date.now();
        }
    }
};


// Lookup key of each banned table: the field it is checked by and the key namespace.
const bannedLookups: { table: string, field: string, keyTable: string }[] = [
    { table: "registered", field: "hex", keyTable: "registered" },
    // Unregistered pubkeys share the registered key: every pubkey check reads it.
    { table: "pubkeys", field: "hex", keyTable: "registered" },
    { table: "mediafiles", field: "original_hash", keyTable: "mediafiles" },
    { table: "ips", field: "ip", keyTable: "ips" },
    { table: "events", field: "event_id", keyTable: "events" },
];

/**
* Loads the banned entities from the database into Redis.
* One query per table and pipelined writes: row by row it was ~15k sequential
* round trips for 5k bans.
**/
const loadBannedEntities = async (): Promise<void> => {

    if (!isModuleEnabled("security", "")) return;

    const bannedEntities = await dbMultiSelect(["originid", "origintable"], "banned", "active = 1", [], false);
    const keys: string[] = bannedEntities.map(entity => `banned:${entity.origintable}:${entity.originid}`);

    const unsupported = bannedEntities.filter(entity => !bannedLookups.some(lookup => lookup.table == entity.origintable));
    if (unsupported.length > 0) logger.warn(`loadBannedEntities - Unsupported table for ${unsupported.length} banned entities: ${[...new Set(unsupported.map(entity => entity.origintable))].join(", ")}`);

    for (const lookup of bannedLookups) {
        // Rows without the field (pre-hash files) are banned by id only: an empty
        // value would write banned:<table>:null and match any lookup with a null.
        const rows = await dbMultiSelect([`t.${lookup.field} AS value`, "b.category AS category"], `banned b JOIN ${lookup.table} t ON t.id = b.originid`,
            `b.active = 1 AND b.origintable = ? AND t.${lookup.field} IS NOT NULL AND t.${lookup.field} <> ''`, [lookup.table], false);
        for (const row of rows) {
            const value = lookup.field == "hex" ? String(row.value).toLowerCase() : String(row.value);
            keys.push(...(lookup.table == "ips" ? ipKeys(value) : [value]).map(key => `banned:${lookup.keyTable}:${key}`));
            if (lookup.field == "hex" && FILES_TOO.includes(String(row.category || ""))) keys.push(`banned:uploads:${value}`);
        }
    }

    lastKeys = new Set(keys);
    const written = await redisCore.setMany(keys, JSON.stringify("1"), { EX: BAN_KEY_TTL });
    if (!written) {
        logger.error(`loadBannedEntities - Failed to write ${keys.length} banned keys to Redis`);
        return;
    }

    await redisCore.set('banned:cache', '1', { EX: Number(getConfig(null, ['redis','expireTime'])) || 300 } );
    logger.debug(`loadBannedEntities - Loaded ${keys.length} banned keys from ${bannedEntities.length} bans`);

};


export { banEntity, unbanEntity, isEntityBanned, isAnyEntityBanned, deleteBannedObjects };