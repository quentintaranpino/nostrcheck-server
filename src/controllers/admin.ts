
import { Request, Response } from "express";
import fs from "fs";
import path from "path";

import { getLogGroups, logger } from "../lib/logger.js";
import { format, getCPUUsage, getNewDate } from "../lib/utils.js";
import { ResultMessagev2, ServerStatusMessage, ServerUpdateMessage } from "../interfaces/server.js";
import { generatePassword } from "../lib/authorization.js";
import { dbDelete, dbInsert, dbMultiSelect, dbSelect, dbUpdate, dbUpdateByIds } from "../lib/database/core.js";
import { allowedFieldNames, allowedFieldNamesAndValues, allowedTableNames, moduleDataReturnMessage, moduleDataKeys, moduleDataIndex, recordKeyFields, banCategoryNames, mediaModerationFilters, mediaModerationNsfwFields, notificationStatusRow } from "../interfaces/admin.js";
import { parseAuthHeader} from "../lib/authorization.js";
import { hextoNpub, normalizePubkey } from "../lib/nostr/NIP19.js";
import { clearAddressCache } from "../lib/nostr/NIP05.js";
import { decideDoubts } from "../lib/doubts.js";
import { readOpinions, tryModel as tryAiModel } from "../lib/moderation/llm.js";
import { dayKey } from "../lib/frontend/account.js";
import { dropPendingCount, findModerationTarget, dbCountModuleData, dbCountTableRows, dbCountMonthModuleData, dbCountBucketModuleData, dbSelectModuleData, dbSelectMediaModerationData, dbCountMediaModeration, dbSelectMediaModerationFacets, dbSelectNotificationStatusBulk, parseMediaModerationFacets, mediaModerationFacetTag } from "../lib/admin.js";
import { formatAccountNumber, getBalance, getUnpaidTransactionsBalance, releaseTransaction } from "../lib/payments/core.js";
import { SPENDABLE_QUERY } from "../lib/payments/ledger.js";
import { getModerationQueueLength, moderateFile } from "../lib/moderation/core.js";
import { addNewUsername } from "../lib/register.js";
import { banEntity, unbanEntity, deleteBannedObjects } from "../lib/security/banned.js";
import { cascadeMediaBan, recategorizeMediaBan } from "../lib/security/cascade.js";
import { startBanCascadeBackfill } from "../lib/security/cascadebackfill.js";

// Old CSAM / SERVICE_ABUSE media bans get the uploader cascade too. Ten minutes
// in, so it doesn't compete with the relay load at startup.
setTimeout(startBanCascadeBackfill, 10 * 60 * 1000).unref();
import { clearLightningCache } from "../lib/lightning.js";
import { followCopies } from "../lib/moderation/copies.js";
import { loadTenants } from "../lib/config/tenant.js";
import { settingProblem, settingValue } from "../lib/config/validate.js";
import { findSetting } from "../lib/frontend/settings/index.js";
import { addInvites, suggestPeople } from "../lib/invitations.js";
import { dismissFileReports, filesByHash, isNudity, readOpenReports, typeOf } from "../lib/reports.js";
import { getInsights } from "../lib/insights.js";
import { getBackupState, startBackup } from "../lib/backup/core.js";
import { freeDatabase, getOldCopy, leaveDatabase } from "../lib/relay/store/oldcopy.js";
import { setAuthCookie } from "../lib/frontend.js";
import { dropFileTags } from "../lib/filetags.js";
import { deleteStoredFile, getFilePath } from "../lib/storage/core.js";
import { releaseContagion, reholdContagion } from "../lib/moderation/contagion.js";
import { getRemuxedPreview, isFragmentedMp4 } from "../lib/moderation/preview.js";
import { isIpAllowed } from "../lib/security/ips.js";
import { applyCloudflareWafRules } from "../lib/security/cloudflare.js";
import { checkCloudflarePurge } from "../lib/security/cfpurge.js";
import { ServedFile, purgeServedFiles, purgeUnservableByIds } from "../lib/servecache.js";
import { eventStore, ExtendedWebSocket } from "../interfaces/relay.js";
import { getEventById } from "../lib/relay/utils.js";
import { HEX64 } from "../interfaces/nostr.js";
import { applyEventsActive, forgetEvent, getEventRows } from "../lib/relay/database.js";
import { applyEventsChecked, readReports } from "../lib/relay/webevents.js";
import { configStore, getConfig, getTenants, isModuleEnabled, removeTenantOverride, setConfig } from "../lib/config/core.js";
import { acceptedSettigsFiles } from "../interfaces/appearance.js";
import { removeSiteImage, saveSiteImage } from "../lib/frontend/site-images.js";
import { listPlugins, refreshPlugins } from "../lib/plugins/core.js";
import { initRedis } from "../lib/redis/client.js";
import { wss } from "../routes/relay.route.js";
import { pickConnections, ConnectionRow } from "../lib/relay/connections.js";
import { getLatestRelease, howToUpdate, compareVersions } from "../lib/updater.js";
import { AuditEvent } from "../interfaces/audit.js";

const redisCore = await initRedis(0, false);

// mediafiles columns that decide whether a file is served (getServeState).
const servingFields = ["active", "held", "checked"];

/**
 * Files that follow an admin decision on the ones the classifier flagged:
 * approving them releases what they held, taking the approval back holds it again.
 *
 * @param ids - Media ids the action was applied to.
 * @param field - checked, nsfw or banned. Anything else does nothing.
 * @param value - Value written.
 * @param tenant - Tenant of the request.
 * @returns The ids released and held by this action.
 */
const followContagion = async (ids: number[], field: string, value: unknown, tenant: string): Promise<{released: number[], held: number[]}> => {
    // nsfw = 0 is not an approval here: undoing an NSFW mark writes it on its way back to pending.
    if (field === "checked" && String(value) === "1") return { released: await releaseContagion(ids, tenant), held: [] };
    if (field === "checked" || ((field === "nsfw" || field === "banned") && String(value) === "1")) return { released: [], held: await reholdContagion(ids, tenant) };
    return { released: [], held: [] };
};

// The same file uploaded by others goes with the one hidden or shown.
const changeCopies = async (ids: number[], field: string, value: string | number, actor: string, tenant: string, ip: string, reason: string = ""): Promise<number[]> => {
    if (field !== "active") return [];
    const active = Number(value) == 1;
    const copies = await followCopies(ids, active);
    if (copies.length == 0) return [];
    await recordModerationEvents(copies.map(copy => ({
        eventtype: moderationEventType(field, value),
        origintable: "mediafiles",
        originid: String(copy.id),
        actor,
        source: "admin",
        tenant,
        pubkey: copy.pubkey,
        ip,
        filehash: copy.original_hash,
        previous_value: active ? "0" : "1",
        new_value: active ? "1" : "0",
        action: "same file as one changed by a moderator",
        reason,
    })));
    void purgeUnservableByIds(copies.map(copy => copy.id));
    return copies.map(copy => copy.id);
};

let hits = 0;
/**
 * Retrieves the server status.
 * 
 * @param req - The request object.
 * @param res - The response object.
 * @returns A promise that resolves to the server status response.
 */
const serverStatus = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`ServerStatus - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    // Check if current module is enabled
    if (!isModuleEnabled("admin", "")) {
        logger.debug("ServerStatus - Attempt to access a non-active module:","admin","|","IP:", reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    // Check if authorization header is valid
	const eventHeader = await parseAuthHeader(req,"serverStatus", true, true, true);
	if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);

	const result: ServerStatusMessage = {
        status: "success",
        message: "Nostrcheck-server is running.",
		version: process.env.npm_package_version || "0.0.0",
		uptime: format(process.uptime()), 
        ramUsage: Math.floor(process.memoryUsage().rss / 1024 / 1024),
        cpuUsage: await getCPUUsage(),
        moderationQueue: getModerationQueueLength(),
	};

    hits++;
    if (hits % 100 == 0) logger.debug(`ServerStatus - ${hits} hits`);

	return res.status(200).send(result);
};

/**
 * GET /admin/insights: the overview figures beyond the counters (disk, uploads,
 * review, AI moderation, errors and restarts), read at most once a minute.
 */
const serverInsights = async (req: Request, res: Response): Promise<Response> => {

    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`serverInsights - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    if (!isModuleEnabled("admin", "")) {
        logger.debug("serverInsights - Attempt to access a non-active module:","admin","|","IP:", reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

	const eventHeader = await parseAuthHeader(req,"serverInsights", true, true, true);
	if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);

    try {
        return res.status(200).send({ status: "success", ...(await getInsights()) });
    } catch (error) {
        logger.error(`serverInsights - Could not read the figures: ${error}`);
        return res.status(500).send({"status": "error", "message": "Could not read the figures"});
    }
};

/**
 * The copy of the relay events in the database: what can be done with it (GET), and doing it
 * (POST, `step`: "leave" to go on with LMDB alone, "free" to delete the copy).
 *
 * @param req - The request object.
 * @param res - The response object.
 * @returns A promise that resolves with the response object.
 */
const relayStorage = async (req: Request, res: Response): Promise<Response> => {

    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`relayStorage - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    if (!isModuleEnabled("admin", "")) {
        logger.debug("relayStorage - Attempt to access a non-active module:","admin","|","IP:", reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    const eventHeader = await parseAuthHeader(req, "relayStorage", true, true, true);
    if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);

    if (req.method == "GET") return res.status(200).send({ status: "success", message: "", ...(await getOldCopy()) });

    const step = String(req.body?.step || "");
    if (step != "leave" && step != "free") return res.status(400).send({"status": "error", "message": "Unknown step"});
    const result = step == "leave" ? await leaveDatabase() : await freeDatabase();
    logger.warn(`relayStorage - ${step}: ${result.message} | ${eventHeader.pubkey}`, "|", reqInfo.ip);
    return res.status(result.status == "success" ? 200 : 409).send(result);
};

/**
 * The copies of the server and how they go (GET), or one more now (POST).
 *
 * @param req - The request object.
 * @param res - The response object.
 * @returns A promise that resolves with the response object.
 */
const serverBackups = async (req: Request, res: Response): Promise<Response> => {

    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`serverBackups - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    if (!isModuleEnabled("admin", "")) {
        logger.debug("serverBackups - Attempt to access a non-active module:","admin","|","IP:", reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    const eventHeader = await parseAuthHeader(req, "serverBackups", true, true, true);
    if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);

    if (req.method == "GET") return res.status(200).send({ status: "success", message: "", ...getBackupState() });

    const result = startBackup();
    logger.info(`serverBackups - ${result.message} | ${eventHeader.pubkey}`, "|", reqInfo.ip);
    return res.status(result.status == "success" ? 200 : 409).send(result);
};

/**
 * Names that match what an admin is typing in a form of the dashboard.
 *
 * @param req - The request object. `q`: what is typed.
 * @param res - The response object.
 * @returns `{ people: ["name@domain"] }`.
 */
const findPeople = async (req: Request, res: Response): Promise<Response> => {

    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`findPeople - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    if (!isModuleEnabled("admin", "")) {
        logger.debug("findPeople - Attempt to access a non-active module:","admin","|","IP:", reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    const eventHeader = await parseAuthHeader(req, "findPeople", true, true, true);
    if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);

    return res.status(200).send({ status: "success", people: await suggestPeople(String(req.query.q ?? "")) });
};

/**
 * Retrieves the server update status.
 *  
 * @param req - The request object.
 * @param res - The response object.
 * @returns A promise that resolves to the server update status response.
 **/
const serverUpdates = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`serverUpdates - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    // Check if current module is enabled
    if (!isModuleEnabled("admin", "")) {
        logger.debug("serverUpdates - Attempt to access a non-active module:","admin","|","IP:", reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    // Check if authorization header is valid
	const eventHeader = await parseAuthHeader(req,"serverUpdates", true, true, true);
	if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);

	const currentVersion = process.env.npm_package_version || "0.0.0";
	const latest = await getLatestRelease();
	const checkFailed = latest.version === null;
	const update = howToUpdate();

	const result: ServerUpdateMessage = {
        status: "success",
        message: "Nostrcheck-server update status.",
        currentVersion,
        latestVersion: latest.version,
        updateAvailable: !checkFailed && compareVersions(latest.version!, currentVersion) > 0,
        releaseUrl: latest.url,
        releasedAt: latest.date,
        updateWay: update.way,
        updateCommand: update.command,
        checkFailed,
    };

	return res.status(200).send(result);
    
};

/**
 * Stops the server.
 * 
 * @param req - The request object.
 * @param res - The response object.
 * @returns A promise that resolves to the response object.
 */
const StopServer = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`StopServer - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    // Check if current module is enabled
    if (!isModuleEnabled("admin", "")) {
        logger.debug("StopServer - Attempt to access a non-active module:","admin","|","IP:", reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    logger.warn("StopServer - Stop server request from IP:", reqInfo.ip);
    res.setHeader('Content-Type', 'application/json');
    
    // Check if authorization header is valid
	const eventHeader = await parseAuthHeader(req,"StopServer", true, true, true);
	if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);

    logger.warn("StopServer - Stopping server...");

    const result : ResultMessagev2 = {
        status: "success",
        message: "Stopping server...",
        };
    // The server saves the relay events before leaving.
    res.once("finish", () => process.emit("SIGTERM", "SIGTERM"));
    return res.status(200).json(result);
};

// The dashboard names an event the database has no row of by its own id. It gets one now, to keep
// what the admin does with it. 0 when it isn't here any more.
const rowOf = async (table: string, id: unknown): Promise<unknown> =>
    table == "events" && typeof id == "string" && HEX64.test(id) ? (await getEventRows([id])).get(id) ?? 0 : id;

/**
 * Updates a record in the database.
 * 
 * @param req - The request object.
 * @param res - The response object.
 * @returns A promise that resolves to the response object.
 */
const updateDBRecord = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`updateDBRecord - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    // Check if current module is enabled
    if (!isModuleEnabled("admin", "")) {
        logger.debug("updateDBRecord - Attempt to access a non-active module:","admin","|","IP:", reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    logger.debug(`updateDBRecord - ${req.method} ${req.path}`, "|", reqInfo.ip);
    res.setHeader('Content-Type', 'application/json');

     // Check if authorization header is valid
	const eventHeader = await parseAuthHeader(req, "updateDBRecord", true, true, true);
	if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);

    
    // Check if the request has the required parameters
     if (!req.body.table || !req.body.field || req.body.value === undefined || req.body.value === null || !req.body.id) {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invalid parameters"
            };
        logger.debug(`updateDBRecord - Invalid parameters`, "|", reqInfo.ip);
        return res.status(400).send(result);
    }

    // Don't show the user the real table names
    const table = moduleDataKeys[req.body.table];
	if (!table) {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invalid table name"
            };
        logger.debug(`updateDBRecord - Invalid table name`, "|", reqInfo.ip);
        return res.status(400).send(result);
    }

    logger.info(`updateDBRecord - Updating ${req.body.table} record with id ${req.body.id} and field ${req.body.field} to ${req.body.value}`);

    // Check if the provided table name and field name are allowed.
    if (!allowedTableNames.includes(table) || 
        !allowedFieldNamesAndValues.some(e => e.field === req.body.field) ||
        !allowedFieldNames.includes(req.body.field)     
        ){
            const result : ResultMessagev2 = {
                status: "error",
                message: "Invalid table name or field name"
            };
            logger.debug(`updateDBRecord - Invalid table name or field name`, "|", reqInfo.ip);
            return res.status(400).send(result);
    }

    req.body.id = await rowOf(table, req.body.id);
    if (req.body.id === 0) return res.status(404).send({ status: "error", message: "Record not found, somebody may have deleted it already" });

    // Check if the provided value is empty
    if (req.body.value === "" && req.body.field != "comments" || req.body.value === null || req.body.value === undefined){
        
        const result : ResultMessagev2 = {
            status: "error",
            message: req.body.field + " cannot be empty.",
            };
        logger.debug(`updateDBRecord - ${req.body.field} cannot be empty`, "|", reqInfo.ip);
        return res.status(400).send(result);
    }

    // Check if we're updating a Redis index field
    const redisTableIndex = moduleDataIndex[req.body.table];
    if (redisTableIndex && req.body.field === redisTableIndex) {
        const currentFieldResult = await dbMultiSelect([redisTableIndex], table, "id = ?", [req.body.id]);
        if (currentFieldResult.length > 0) {
            const currentFieldValue = currentFieldResult[0][redisTableIndex];
            if (currentFieldValue) {
                await redisCore.del(`${table}:${currentFieldValue}`);
            }
        }
    }

    // Audit snapshot, taken before the write. This endpoint is the one the file
    // viewer switches (Space / V / N) and the table toolbar buttons post to, so
    // without this the fastest moderation path in the admin would leave no trace.
    const singleEventType = table != "plugins" ? moderationEventType(req.body.field, req.body.value) : "";
    const singleSnapshot = singleEventType !== "" ? await readModerationSnapshot(table, [req.body.field], [Number(req.body.id)]) : {};

    const lightningPubkey = table == "lightning" && req.body.field == "pubkey" ? (await dbMultiSelect(["pubkey"], table, "id = ?", [req.body.id]))[0]?.pubkey : "";

    // Keys are compared letter by letter everywhere else.
    if (table == "registered" && (req.body.field == "hex" || req.body.field == "pubkey")) {
        const hex = await normalizePubkey(req.body.value);
        if (hex == "") return res.status(400).send({ status: "error", message: "That is not a public key" });
        req.body.value = req.body.field == "hex" ? hex : await hextoNpub(hex);
    }
    const addressBefore = table == "registered" ? await dbMultiSelect(["username", "domain"], table, "id = ?", [req.body.id]) : [];

    let update;
    if (table == "plugins"){
        // Special case for plugins
        const known = (await listPlugins(req.body.tenant)).some((p) => p.name === req.body.id);
        update = known && await setConfig(req.body.tenant, ["plugins", "list", req.body.id, "enabled"], [true, 1, "1", "true"].includes(req.body.value));
        if (update) refreshPlugins();
    }else {
        // Update table with new value
        update = await dbUpdate(table, { [req.body.field]: req.body.value }, ["id"], [req.body.id]);
    }
    if (update) {

        if (singleEventType !== "") {
            const before = singleSnapshot[String(req.body.id)];
            await recordModerationEvent({
                eventtype: singleEventType,
                origintable: table,
                originid: String(req.body.id),
                actor: eventHeader.pubkey,
                source: "admin",
                tenant: req.hostname,
                pubkey: before ? String(before.pubkey || "") : "",
                ip: reqInfo.ip,
                filehash: before ? String(before.original_hash || "") : "",
                previous_value: before ? String(before[req.body.field]) : "",
                new_value: String(req.body.value),
            });
        }

        if (table === "events" && req.body.field === "active") await applyEventsActive([Number(req.body.id)], Number(req.body.value) == 1);
        if (table === "events" && req.body.field === "checked") await applyEventsChecked([Number(req.body.id)], Number(req.body.value) == 1);

        // The domains answered for change now, not at the next start.
        if (table === "domains") await loadTenants();
        if (table === "registered") await clearAddressCache([...addressBefore, ...await dbMultiSelect(["username", "domain"], table, "id = ?", [req.body.id])]);

        // The redirect of an address changed or switched off, and of the key it belonged to.
        if (table === "lightning") {
            if (req.body.field == "pubkey") await clearLightningCache(lightningPubkey);
            await clearLightningCache((await dbMultiSelect(["pubkey"], table, "id = ?", [req.body.id]))[0]?.pubkey);
        }

        if (table === "mediafiles" && singleEventType !== "") await followContagion([Number(req.body.id)], req.body.field, req.body.value, req.hostname);

        const copies = table === "mediafiles" ? await changeCopies([Number(req.body.id)], req.body.field, req.body.value, eventHeader.pubkey, req.hostname, reqInfo.ip) : [];

        // Create redis key if necessary
        if (redisTableIndex && req.body.field === redisTableIndex) {
            await redisCore.set(`${table}:${req.body.value}`, req.body.id.toString());
        }

        // Switched off or back to review: out of the serve cache and the CDN.
        if (table === "mediafiles" && servingFields.includes(req.body.field)) void purgeUnservableByIds([req.body.id]);

        // If we are updating ips table, we need to update the Redis cache
        if (table === "ips") {
            const ipData = await dbMultiSelect(["ip", "checked", "active"], table, "id = ?", [req.body.id]);
            await redisCore.hashSet(`ips:${ipData[0].ip}`, {
                checked: ipData[0].checked.toString(),
                active: ipData[0].active.toString()
            });
        }

        const result : ResultMessagev2 & { copies: number[] } = {
            status: "success",
            message: req.body.value,
            copies,
            };
        logger.info(`updateDBRecord - Record updated successfully: ${req.body.field} set to ${req.body.value}`, "|", reqInfo.ip);
        return res.status(200).send(result);
    } else {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Failed to update record"
            };
        logger.error(`updateDBRecord - Failed to update record`, "|", reqInfo.ip);
        return res.status(500).send(result);
    }
}

/**
 * Handles upload or restore of custom file settings like logos and icons.
 */
const updateSettingsFile = async (req: Request, res: Response): Promise<Response> => {    
    const reqInfo = res.locals.reqInfo ?? await isIpAllowed(req);
    if (reqInfo.banned) {
        logger.debug(`updateSettingsFile - Unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({ status: "error", message: reqInfo.comments });
    }

    if (!isModuleEnabled("admin", "")) {
        logger.debug(`updateSettingsFile - Admin module disabled | IP:`, reqInfo.ip);
        return res.status(403).send({ status: "error", message: "Module is not enabled" });
    }

    logger.info(`updateSettingsFile - ${req.method} ${req.path}`, "|", reqInfo.ip);
    res.setHeader("Content-Type", "application/json");

    const eventHeader = await parseAuthHeader(req, "updateSettingsFile", true, true, true);
    if (eventHeader.status !== "success") {
        return res.status(401).send({ status: eventHeader.status, message: eventHeader.message });
    }
    setAuthCookie(res, eventHeader.authkey);

    const domain = typeof req.body?.domain === "string" ? req.body.domain : "global";

    // Domain maps to a subdirectory, so it MUST be a simple tenant label.
    // Reject anything with path separators, traversal sequences, or non-safe chars.
    if (!/^[a-zA-Z0-9._-]+$/.test(domain) || domain == "." || domain == "..") {
        logger.debug(`updateSettingsFile - Rejected unsafe domain value: ${domain} | ${reqInfo.ip}`);
        return res.status(400).send({ status: "error", message: "Invalid domain" });
    }

    const tenantsBase = path.resolve("./src/pages/static/resources/tenants");

    for (const settingKey of acceptedSettigsFiles) {
        const file = (req.files as Express.Multer.File[]).find(f => f.fieldname === settingKey);
        const restore = req.body[`${settingKey}.default`] === "true";

        const outputPath = path.resolve(tenantsBase, domain);

        // Defence in depth: the resolved path must still sit inside the tenants dir.
        if (outputPath !== tenantsBase && !outputPath.startsWith(tenantsBase + path.sep)) {
            logger.debug(`updateSettingsFile - Path escapes tenants dir: ${outputPath} | ${reqInfo.ip}`);
            return res.status(400).send({ status: "error", message: "Invalid domain" });
        }

        if (restore) {
            if (await removeSiteImage(settingKey, outputPath)) {
                logger.info(`updateSettingsFile - Removed override for ${settingKey}`, "|", reqInfo.ip);
                return res.status(200).send({ status: "success", message: `Restored default for ${settingKey}` });
            }
            logger.debug(`updateSettingsFile - No override found to delete for ${settingKey}`, "|", reqInfo.ip);
            return res.status(404).send({ status: "error", message: `No override found to delete for ${settingKey}` });
        }

        if (file) {
            let problem = "";
            try {
                problem = await saveSiteImage(settingKey, outputPath, file.buffer, Number(getConfig(null, ["media", "maxInputPixels"])) || 200000000);
            } catch (error) {
                logger.error(`updateSettingsFile - Failed to save ${settingKey}:`, error);
                return res.status(500).send({ status: "error", message: "The image could not be saved" });
            }
            if (problem != "") {
                logger.debug(`updateSettingsFile - Image refused, field:${settingKey}: ${problem}`, "|", reqInfo.ip);
                return res.status(400).send({ status: "error", message: problem });
            }

            logger.info(`updateSettingsFile - Updated settings file successfully, field:${settingKey}`, "|", reqInfo.ip);
            return res.status(200).send({ status: "success", message: `Field: ${settingKey} updated successfully` });
        }
    }

    logger.debug(`updateSettingsFile - No file or restore directive received`, "|", reqInfo.ip);
    return res.status(400).send({ status: "error", message: "No valid file or restore directive received." });

};

/**
 * Resets the password for a user.
 * 
 * @param req - The request object.
 * @param res - The response object.
 * @returns A promise that resolves to the response object.
 */
const resetUserPassword = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`resetUserPassword - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    // Check if current module is enabled
    if (!isModuleEnabled("admin", "")) {
        logger.debug(`resetUserPassword - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }
   
    logger.info(`resetUserPassword - ${req.method} ${req.path}`, "|", reqInfo.ip);
    res.setHeader('Content-Type', 'application/json');
    
     // Check if authorization header is valid
	const eventHeader = await parseAuthHeader(req, "resetUserPassword", true, true, true);
	if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);

    // Check if the request has the required parameters
    if (!req.body.pubkey || !req.body.domain) {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invalid parameters"
            };
        logger.debug(`resetUserPassword - Invalid parameters`, "|", reqInfo.ip);
        return res.status(400).send(result);
    }

    const newPass = await generatePassword(req.body.domain, req.body.pubkey, false, true)
    if (newPass == "") {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Failed to generate new password"
            };
        logger.error(`resetUserPassword - Failed to generate new password`, "|", reqInfo.ip);
        return res.status(500).send(result);
    }

    const result : ResultMessagev2 = {
        status: "success",
        message: "New password generated for " + req.body.pubkey,
        };
    logger.info(`resetUserPassword - New password generated for ${req.body.pubkey} successfully`, "|", reqInfo.ip);
    return res.status(200).send(result);
   
};

/**
 * Deletes a record from the database.
 * 
 * @param req - The request object.
 * @param res - The response object.
 * @returns A Promise that resolves to the response object.
 */
const deleteDBRecord = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`deleteDBRecord - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    // Check if current module is enabled
    if (!isModuleEnabled("admin", "")) {
        logger.debug(`deleteDBRecord - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    logger.info(`deleteDBRecord - ${req.method} ${req.path}`, "|", reqInfo.ip);
    res.setHeader('Content-Type', 'application/json');

     // Check if authorization header is valid
	const eventHeader = await parseAuthHeader(req, "deleteDBRecord", true, true, true);
	if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);

    // Check if the request has the required parameters
    if (!req.body.table || !req.body.id) {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invalid parameters"
            };
        logger.debug(`deleteDBRecord - Invalid parameters`, "|", reqInfo.ip);
        return res.status(400).send(result);
    }

      // Verify that table is a string
      if (typeof req.body.table !== 'string') {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invalid table parameter"
        };
        logger.debug(`deleteDBRecord - Invalid table parameter`, "|", reqInfo.ip);
        return res.status(400).send(result);
    }

    // Verify that id is a number, or the id of an event
    if (typeof req.body.id !== 'number' && !(req.body.table == "eventsData" && HEX64.test(String(req.body.id)))) {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invalid id parameter"
        };
        logger.debug(`deleteDBRecord - Invalid id parameter`, "|", reqInfo.ip);
        return res.status(400).send(result);
    }

    // Don't show the user the real table names
    const table = moduleDataKeys[req.body.table];
	if (!table) {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invalid table name"
            };
        logger.debug(`deleteDBRecord - Invalid table name`, "|", reqInfo.ip);
        return res.status(400).send(result);
    }

    req.body.id = await rowOf(table, req.body.id);

    // An invoice goes with its entries, and only when it is certain that nobody paid it.
    if (table == "transactions") {
        const released = await releaseTransaction(req.body.id);
        if (released != "gone") {
            return res.status(409).send({ status: "error", message: released == "paid" ? "It is paid, so it stays" : "It can still be paid, or the wallet did not answer. Try again once it expires" });
        }
        logger.info(`deleteDBRecord - Unpaid invoice deleted: ${req.body.id}`, "|", reqInfo.ip);
        return res.status(200).send({ status: "success", message: "Record deleted" });
    }

    // Check if the provided table name is allowed.
    if (!allowedTableNames.includes(table)){
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invalid table name"
        };
        logger.debug(`deleteDBRecord - Invalid table name`, "|", reqInfo.ip);
        return res.status(400).send(result);
    }

    // Read what is about to disappear, before anything touches it. This has to
    // happen here and not next to the audit call: by then the row is gone and all
    // that could be recorded is an id nobody will be able to interpret later.
    const deleteSnapshot = await readModerationSnapshot(table, recordKeyFields[table] || [], [Number(req.body.id)]);

    // A ban goes by the key or the bytes, and its record is what remembers it: deleting one of
    // them would let back every address of that person, or every copy of that file.
    if (table == "registered" || table == "mediafiles") {
        const banned = await dbMultiSelect(["id"], "banned", "originid = ? AND origintable = ? AND active = 1", [req.body.id, table], true);
        if (banned.length > 0) {
            logger.info(`deleteDBRecord - Not deleted, it is banned: ${table} | ${req.body.id} | ${reqInfo.ip}`);
            return res.status(409).send({ status: "error", message: table == "mediafiles" ? "It is banned, and its record keeps the ban. Delete the stored file instead, or unban it first" : "It is banned, and its record keeps the ban. Unban it first" });
        }
    }

    // Special case for mediafiles table
    let deletedFile : ServedFile | null = null;
    if (table == "mediafiles") {
        // Read now: once the row is gone its URLs can't be worked out for the purge.
        const servedRow = await dbMultiSelect(["filename", "hash", "original_hash", "pubkey", "mimetype"], "mediafiles", "id = ?", [req.body.id]);
        if (servedRow.length > 0) deletedFile = servedRow[0];
        if (!deletedFile) {
            const result : ResultMessagev2 = {
                status: "error",
                message: "Failed to delete record",
            };
            logger.debug(`deleteDBRecord - Failed to delete record`, "|", reqInfo.ip);
            return res.status(400).send(result);
        }
        
        // The stored file goes only when no other record uses it
        const stored = await deleteStoredFile(req.body.id, deletedFile.filename);
        if (stored.status != "success") {
            const result : ResultMessagev2 = {
                status: "error",
                message: "Failed to delete record"
            };
            logger.error(`deleteDBRecord - Failed to delete record, ${stored.status}`, "|", reqInfo.ip);
            return res.status(500).send(result);
        }
    }

    // Special case for relay events, must be deleted from the relay sharedDB
    let deletedEventId = "";
    if (table == "events") {
        const eventData = await dbMultiSelect(["event_id"], "events", "id = ?", [req.body.id]);
        if (eventData.length == 0) {
            const result : ResultMessagev2 = {
                status: "error",
                message: "Failed to delete record"
            };
            logger.debug(`deleteDBRecord - Failed to delete record`, "|", reqInfo.ip);
            return res.status(400).send(result);
        }
        const eventId = eventData[0].event_id;
        deletedEventId = eventId;
        const indexEntry = eventStore.eventIndex.get(eventId);
        if (indexEntry) {
            if (indexEntry) {
                const event = await getEventById(eventId, eventStore);
                if (event) {
                    eventStore.pendingDelete.set(eventId, event);
                    logger.info(`Added event ${eventId} to pendingDelete for cleanup`);
                }
                
                eventStore.eventIndex.delete(eventId);
            }
        }
    }

    // Check Redis cache for the record.
    const redisTableIndex = moduleDataIndex[req.body.table]
    if (redisTableIndex) {
        const result = await dbMultiSelect([redisTableIndex], table, "id = ?", [req.body.id]);
        const indexValue = result[0]?.[redisTableIndex];
        if (indexValue) {
            await redisCore.del(`${table}:${indexValue}`);
        }
    }

    // Special case for ips table
    if (table == "ips") {
        const ip = await dbMultiSelect(["ip"], table, "id = ?", [req.body.id]);
        if (ip.length == 0) return res.status(404).send({ status: "error", message: "Record not found, somebody may have deleted it already" });
        const redisKeyIp = `ips:${ip[0].ip}`;
        const redisKeyIpWindow = `ips:window:${ip[0].ip}`;
        await redisCore.del(redisKeyIp);
        await redisCore.del(redisKeyIpWindow);
    }

    let deletedAddress: { username: string, domain: string } | null = null;
    // Special case for registered table (can't delete public user)
    if (table == "registered") {
        const dbData = await dbMultiSelect(["username", "domain"], table, "id = ?", [req.body.id]);
        if (dbData.length == 0) return res.status(404).send({ status: "error", message: "Record not found, somebody may have deleted it already" });
        deletedAddress = dbData[0];
        if (dbData[0].username === "public") {
            const result : ResultMessagev2 = {
                status: "error",
                message: "Cannot delete public user"
            };
            logger.debug(`deleteDBRecord - Attempt to delete public user`, "|", reqInfo.ip);
            return res.status(400).send(result);
        }
        // Its sats would stay in the ledger without an owner.
        const balance = Number(await dbSelect(SPENDABLE_QUERY, "balance", [formatAccountNumber(Number(req.body.id)).toString()])) || 0;
        if (balance > 0) return res.status(409).send({ status: "error", message: `It has a balance of ${balance.toLocaleString("en")} sats. Take it out first, with Add balance and a negative amount` });
    }

    // The redirect goes with the row.
    const lightningPubkey = table == "lightning" ? (await dbMultiSelect(["pubkey"], table, "id = ?", [req.body.id]))[0]?.pubkey : "";

    // Unban the record if it was banned and delete it from banned redis cache.
    // Attributed too: the unban this triggers is an admin decision, not the
    // server's own.
    if (table != "registered" && table != "mediafiles") await unbanEntity(req.body.id, table, eventHeader.pubkey, "admin");

    // Delete record from table
    const deletedRecord = await dbDelete(table, ['id'], [req.body.id]);
    if(deletedRecord){

        if (deletedEventId != "") await forgetEvent(deletedEventId);
        if (deletedAddress) await clearAddressCache([deletedAddress]);
        if (deletedFile) await dropFileTags(req.body.id);
        if (deletedFile) void purgeServedFiles([deletedFile]);
        if (table == "domains") await loadTenants();
        if (lightningPubkey) await clearLightningCache(lightningPubkey);

        // A deletion is the one change nobody can reconstruct from the data
        // afterwards, so it gets the same trail as the rest. previous_value keeps
        // the human key of the row (filename, username, ip...), new_value says it
        // is gone, and details carries the remaining key columns.
        const before = deleteSnapshot[String(req.body.id)];
        const keyFields = recordKeyFields[table] || [];
        const details : Record<string, unknown> = { table };
        for (const keyField of keyFields) {
            if (before && before[keyField] != undefined) details[keyField] = String(before[keyField]);
        }
        await recordModerationEvent({
            eventtype: "deleted",
            origintable: table,
            originid: String(req.body.id),
            actor: eventHeader.pubkey,
            source: "admin",
            tenant: req.hostname,
            pubkey: before ? String(before.pubkey || "") : "",
            ip: reqInfo.ip,
            filehash: before ? String(before.original_hash || "") : "",
            previous_value: before && keyFields.length > 0 ? String(before[keyFields[0]] || "") : "",
            new_value: "deleted",
            details,
        });

        const result : ResultMessagev2 = {
            status: "success",
            message: "Record deleted succesfully",
            };
        logger.info(`deleteDBRecord -  Record deleted succesfully: ${req.body.table} | ${req.body.id} | ${reqInfo.ip}`);
        return res.status(200).send(result);
    } else {
        
        const result : ResultMessagev2 = {
            status: "error",
            message: "Failed to delete record",
            };
        logger.error(`deleteDBRecord - Failed to delete record: ${req.body.table} | ${req.body.id} | ${reqInfo.ip}`);
        return res.status(500).send(result);
    }
}

   
/**
 * Inserts a record into the database.
 * 
 * @param req - The request object.
 * @param res - The response object.
 * @returns A promise that resolves to the response object.
 */
const insertDBRecord = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`insertDBRecord - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    // Check if current module is enabled
    if (!isModuleEnabled("admin", "")) {
        logger.debug(`insertDBRecord - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    logger.info(`insertDBRecord - ${req.method} ${req.path}`, "|", reqInfo.ip);
    res.setHeader('Content-Type', 'application/json');

     // Check if authorization header is valid
	const eventHeader = await parseAuthHeader(req, "insertDBRecord", true, true, true);
	if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);

    // Check if the request has the required parameters
    if (!req.body.table || !req.body.row) {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invalid parameters"
            };
        logger.debug(`insertDBRecord - Invalid parameters`, "|", reqInfo.ip);
        return res.status(400).send(result);
    }

    // Don't show the user the real table names
    const table = moduleDataKeys[req.body.table];
	if (!table) {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invalid table name"
            };
        logger.debug(`insertDBRecord - Invalid table name`, "|", reqInfo.ip);
        return res.status(400).send(result);
    }

    if (req.body.table == "invitesData") {
        const made = await addInvites(req.body.row, eventHeader.pubkey);
        if (typeof made == "string") return res.status(400).send({status: "error", message: made});
        logger.info(`insertDBRecord - ${made} invite(s) added | ${reqInfo.ip}`);
        return res.status(200).send({status: "success", message: String(made)});
    }

    let errorFound = false;
    await Object.entries(req.body.row).forEach(([field, value]) => {
        if (field == "id" || field == "date" || field == "comments"){return;}
        if (!allowedTableNames.includes(table) || 
            !allowedFieldNamesAndValues.some(e => e.field === field) ||
            !allowedFieldNames.includes(field)     
            ){
                logger.debug(`insertDBRecord - Invalid table name: ${table} or field name: ${field} | ${reqInfo.ip}`);
                errorFound = true;
        }

        // Check if the provided value is empty
        if (value === ""){
            logger.debug(`insertDBRecord - ${field} cannot be empty | ${reqInfo.ip}`);
            errorFound = true;
        }
        
    });

    if (errorFound){
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invalid table name or field name"
        };
        return res.status(400).send(result);
    }

    // Remove id from row object
    delete req.body.row["id"];

    // Specific case for registered table
    if (req.body.table == "registeredData"){
        const hex = await normalizePubkey(req.body.row["hex"]);
        if (hex == "" || await normalizePubkey(req.body.row["pubkey"]) != hex){

            const result : ResultMessagev2 = {
                status: "error",
                message: "Invalid npub / hex",
                };
            logger.debug(`insertDBRecord - Invalid npub / hex : ${req.body.row["pubkey"]} / ${req.body.row["hex"]} | ${reqInfo.ip}`);
            return res.status(400).send(result);
        }
    }

    // Insert records into the table
    let insert : number = 0;
    if (req.body.table == "registeredData"){
        insert = await addNewUsername(req.body.row["username"], req.body.row["hex"], req.body.row["password"], req.body.row["domain"], req.body.row["comments"], true, "", false, false, req.body.row["allowed"]);
    }else{
        insert = await dbInsert(table, Object.keys(req.body.row), Object.values(req.body.row));
    }

    if (insert === 0) {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Failed to insert records",
            };
        logger.error(`insertDBRecord - Failed to insert records | ${reqInfo.ip}`);
        return res.status(500).send(result);
    }

    if (table == "domains") await loadTenants();

    // Update redis cache
    const redisTableIndex = moduleDataIndex[req.body.table];
    if (redisTableIndex && req.body.row[redisTableIndex]) {
        const indexValue = req.body.row[redisTableIndex];
        await redisCore.set(`${table}:${indexValue}`, insert.toString());
    }

    const result : ResultMessagev2 = {
        status: "success",
        message: insert.toString(),
        };

    logger.info(`insertDBRecord - Record inserted succesfully: ${req.body.table} | ${insert} | ${reqInfo.ip}`);
    return res.status(200).send(result);
}


/**
 * Updates the settings of the server.
 * 
 * @param req - The request object with the new settings on the body. (name and value; or name, domain and inherit: true to remove a tenant override)
 * @param res - The response object with the result of the operation.
 * @returns A promise that resolves to the response object.
 */
const updateSettings = async (req: Request, res: Response): Promise<Response> => {
    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned) {
        logger.debug(`updateSettings - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({ status: "error", message: reqInfo.comments });
    }

    if (!isModuleEnabled("admin", "")) {
        logger.debug(`updateSettings - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
        return res.status(403).send({ status: "error", message: "Module is not enabled" });
    }

    logger.info(`updateSettings - ${req.method} ${req.path}`, "|", reqInfo.ip);
    res.setHeader("Content-Type", "application/json");

    const eventHeader = await parseAuthHeader(req, "updateSettings", true, true, true);
    if (eventHeader.status !== "success") {
        return res.status(401).send({ status: eventHeader.status, message: eventHeader.message });
    }
    setAuthCookie(res, eventHeader.authkey);

    const { name, value, domain, inherit } = req.body;

    if (!name || typeof name !== "string") {
        logger.debug(`updateSettings - Invalid parameters`, "|", reqInfo.ip);
        return res.status(400).send({ status: "error", message: "Invalid parameters" });
    }

    // Only what the settings page offers: the rest of the config is not written from the web.
    const setting = findSetting(name, configStore.global);
    if (!setting) {
        logger.debug(`updateSettings - Unknown setting, field:${name}`, "|", reqInfo.ip);
        return res.status(400).send({ status: "error", message: "There is no setting with that name" });
    }

    const keyPath = name.split(".");
    const targetDomain = typeof domain === "string" ? domain : "";

    // Back to global: the tenant drops its own value instead of storing a copy of the global one.
    if (inherit === true) {
        if (targetDomain == "") {
            logger.debug(`updateSettings - Override removal without a domain, field:${name}`, "|", reqInfo.ip);
            return res.status(400).send({ status: "error", message: "A domain is required to go back to the global value" });
        }
        const removed = await removeTenantOverride(targetDomain, keyPath);
        if (!removed) {
            logger.error(`updateSettings - Failed to remove override, field:${name} domain:${targetDomain}`, "|", reqInfo.ip);
            return res.status(500).send({ status: "error", message: `Failed to remove the override of field: ${name}` });
        }
        if (name.startsWith("plugins.") || name.startsWith("server.availableModules.plugins.")) refreshPlugins();
        logger.info(`updateSettings - Removed override, field:${name} domain:${targetDomain}`, "|", reqInfo.ip);
        return res.status(200).send({ status: "success", message: `Field: ${name} follows the global value` });
    }

    // Lists (relay.tags, relay.language_tags) arrive as the text of the field.
    // Stored like that they stayed strings and the readers expected arrays.
    // Numbers too, from a form or from a config of an old version.
    const newValue = settingValue(setting, value);

    const problem = settingProblem(setting, newValue);
    if (problem != "") {
        logger.debug(`updateSettings - Value rejected, field:${name}`, "|", reqInfo.ip);
        return res.status(400).send({ status: "error", message: problem });
    }

    if (targetDomain != "" && setting.global) {
        logger.debug(`updateSettings - Global setting for a domain, field:${name} domain:${targetDomain}`, "|", reqInfo.ip);
        return res.status(400).send({ status: "error", message: "This setting is the same for every domain" });
    }

    const success = await setConfig(targetDomain, keyPath, newValue);

    if (!success) {
        logger.error(`updateSettings - Failed to update settings, field:${name} `, "|", reqInfo.ip);
        return res.status(500).send({ status: "error", message: `Failed to update field: ${name}` });
    }

    if (name.startsWith("plugins.") || name.startsWith("server.availableModules.plugins.")) refreshPlugins();

    if (name === "redis.expireTime") {
        const flushResult = await redisCore.flushAll();
        if (flushResult) {
            logger.info(`updateSettings - Redis cache flushed`, "|", reqInfo.ip);
        }
    }

    logger.info(`updateSettings - Updated settings successfully, field:${name}`, "|", reqInfo.ip);
    return res.status(200).send({ status: "success", message: `Field: ${name} updated successfully` });
};

const getModuleData = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`getModuleData - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    // Check if current module is enabled
    if (!isModuleEnabled("admin", "")) {
        logger.debug(`getModuleData - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    logger.info(`getModuleData - ${req.method} ${req.path}`, "|", reqInfo.ip);

    // Check if authorization header is valid
	const eventHeader = await parseAuthHeader(req, "getModuleData", true, true, true);
	if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);  

    // Check if the request has the required parameters
    if (!req.query.module) {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invalid parameters"
            };
        logger.debug(`getModuleData - Invalid parameters`, "|", reqInfo.ip);
        return res.status(400).send(result);
    }

    const module : string = req.query.module as string;
    const offset = Number(req.query.offset);
    const limit = Number(req.query.limit);
    const order = req.query.order as string;
    const search = req.query.search as string;
    const sort = req.query.sort as string;
    const filter = req.query.filter as string;
    const tenant = req.query.tenant as string || '';

    let filterObject = {};  
    if (filter!=undefined && filter!=null && filter!="") {
        try{
            filterObject = Object.entries(JSON.parse(filter)).map(([key, value]) => ({
                field: key,
                value: typeof value === 'string' ? value : JSON.stringify(value)
            }));
        }catch(e){
            logger.debug(`getModuleData - Invalid filter`, "|", reqInfo.ip);
            return res.status(400).send({"status": "error", "message": "Invalid filter"});
        }
    }

    logger.debug("module, offset, limit, order, search, sort, filter) : ", module, offset, limit, order, search, sort, filterObject);
 
    
    let data;
    if (module === "logs") {
        data = getLogGroups(offset, limit, order, sort, search, Array.isArray(filterObject) ? filterObject : []);
    } else if (module === "plugins") {
        const allPlugins =  (await listPlugins(tenant)).map((p) => ({
            id: p.name,
            name: p.name,
            module: p.module || (p.enabled ? "all" : ""),
            order: p.order ?? 0,
            enabled: p.enabled ? 1 : 0
        }));

        data = {
            total: allPlugins.length,
            totalNotFiltered: allPlugins.length,
            rows: allPlugins.slice(offset, offset + limit)
        };

    } else if (module == "relay.connections") {

        const connections: ConnectionRow[] = [];
        wss?.clients.forEach((client) => {
            const ws = client as ExtendedWebSocket;
            if (ws.reqInfo) connections.push({ ...ws.reqInfo, country: ws.country || "" });
        });

        const country = Array.isArray(filterObject) ? filterObject.find(item => item.field == "country")?.value : "";
        const rows = pickConnections(connections, { search, country, sort, order });

        data = {
            total: rows.length,
            totalNotFiltered: connections.length,
            rows: rows.slice(offset, offset + limit)
        };
    } else if (module == "reports") {

        // BUD-09 reports are stored as kind 1984 nostr events. Each `x` tag in
        // the event spawns one row in the admin view, joined to mediafiles by
        // hash so the admin can see which blob each row refers to.
        const all = await readReports();
        const text = (search || "").replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 64).toLowerCase();
        let matching = text == "" ? all : all.filter(row => [row.reporter, row.content, row.blob_hash].some(value => String(value || "").toLowerCase().includes(text)));

        // The frontend toolbar uses {checked: "!1"} to mean "show only pending
        // reports", the same convention dbSelectModuleData uses for the other tables.
        let waiting: number | undefined;
        if (Array.isArray(filterObject)) {
            for (const item of filterObject as { field: string, value: string }[]) {
                if (item.field === "todo" && item.value === "1") {
                    const open = await readOpenReports(true);
                    waiting = open.files.size;
                    matching = matching.filter(row => open.reports.has(row.id) && open.hashes.has(String(row.blob_hash || "").toLowerCase()));
                }
                const flag = item.field === "checked" ? /^(!?)([01])$/.exec(String(item.value)) : null;
                if (flag) matching = matching.filter(row => (row.checked == Number(flag[2])) != (flag[1] == "!"));
            }
        }

        // The report and the hash break ties, or a row could show up in two pages.
        const sortable = ["id", "created_at", "reporter", "content", "blob_hash", "report_type_extra", "event_id"] as const;
        const sortField = sortable.find(field => field == sort) || "created_at";
        const direction = /^asc$/i.test(order || "") ? 1 : -1;
        const compare = (a: string | number | null, b: string | number | null): number => typeof a == "number" && typeof b == "number" ? a - b : String(a ?? "").localeCompare(String(b ?? ""), "en", { sensitivity: "base" });
        matching = [...matching].sort((a, b) => direction * compare(a[sortField], b[sortField]) || b.id - a.id || compare(a.blob_hash, b.blob_hash));

        // What became of each one, and when.
        const reportRows: any[] = matching.slice(Number(offset) || 0, (Number(offset) || 0) + (Number(limit) || 50));
        // The files, looked up apart by their indexes: joined to each row they took minutes.
        const eventIds = new Set(reportRows.map(row => row.event_id));
        const namedRows = all.filter(row => eventIds.has(row.event_id));
        const hosted = await filesByHash(namedRows.map(row => String(row.blob_hash || "").toLowerCase()));
        const copiesOf = (hash: string) => hosted.filter(file => file.hash == hash || file.original_hash == hash);
        for (const row of reportRows) {
            const copies = copiesOf(String(row.blob_hash || "").toLowerCase());
            const last = copies.reduce((newest, file) => newest == null || file.id > newest.id ? file : newest, null as typeof copies[number] | null);
            // The banned copy, if any, is the one its date comes from.
            const banned = copies.find(file => file.banned);
            row.blob_id = (banned || last)?.id ?? null;
            row.blob_active = last ? last.active : null;
            row.blob_filename = last ? last.filename : null;
            row.blob_banned = banned ? 1 : 0;
            row.blob_nsfw = copies.some(file => file.nsfw) ? 1 : 0;
            // Files of the report that are here and still up keep it open.
            row.blobs_open = new Set(namedRows.filter(named => named.event_id == row.event_id).map(named => String(named.blob_hash).toLowerCase())
                .filter(hash => { const all = copiesOf(hash); return all.length > 0 && !all.some(file => file.banned); })).size;
        }
        const closedIds = reportRows.filter(row => Number(row.checked) == 1).map(row => String(row.id));
        const bannedIds = reportRows.filter(row => Number(row.blob_banned) == 1 && row.blob_id != null).map(row => String(row.blob_id));
        const closings = closedIds.length == 0 ? [] : await dbMultiSelect(["originid", "MAX(createddate) AS at"], "auditlog", `origintable = 'events' AND eventtype = 'checked_set' AND originid IN (${closedIds.map(() => "?").join(",")}) GROUP BY originid`, closedIds, false);
        const bans = bannedIds.length == 0 ? [] : await dbMultiSelect(["originid", "MAX(createddate) AS at"], "banned", `origintable = 'mediafiles' AND active = '1' AND originid IN (${bannedIds.map(() => "?").join(",")}) GROUP BY originid`, bannedIds, false);
        const dayOf = (list: any[], id: unknown): string => {
            const at = list.find(item => String(item.originid) == String(id))?.at;
            return at ? new Date(at).toISOString().slice(0, 10) : "";
        };
        for (const row of reportRows) {
            const banned = Number(row.blob_banned) == 1;
            row.state = banned ? "banned" : row.blob_nsfw == 1 && isNudity(typeOf(row.report_type_extra)) ? "nsfw" : Number(row.checked) == 1 ? "dismissed" : row.blob_id == null ? "gone" : "todo";
            row.state_date = banned ? dayOf(bans, row.blob_id) : row.state == "dismissed" ? dayOf(closings, row.id) : "";
        }

        data = {
            total: matching.length,
            totalNotFiltered: all.length,
            rows: reportRows,
            waiting
        };
    }

    else {
        data = await dbSelectModuleData(module, offset, limit, order, sort, search, filterObject);
    }

    const returnMessage : moduleDataReturnMessage = {
        total: data.total,
        totalNotFiltered: data.totalNotFiltered,
        rows: data.rows,
        ...("searched" in data ? { searched: data.searched } : {}),
        ...("waiting" in data && data.waiting !== undefined ? { waiting: data.waiting } : {}) }

    logger.info(`getModuleData - Data retrieved succesfully`, "|", reqInfo.ip);
    return res.status(200).send(returnMessage);

}

const getModuleCountData = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`getModuleCountData - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }
    
    // Check if current module is enabled
    if (!isModuleEnabled("admin", "")) {
        logger.debug(`getModuleCountData - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    logger.info(`getModuleCountData - ${req.method} ${req.path}`, "|", reqInfo.ip);

    // Check if authorization header is valid
    const eventHeader = await parseAuthHeader(req, "updateSettings", true, true, true);
    if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);  

    // Check if the request has the required parameters
    if (!req.query.module || !req.query.action) {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invalid parameters"
            };
        logger.debug(`getModuleCountData - Invalid parameters`, "|", reqInfo.ip);
        return res.status(400).send(result);
    }

    const module : string = req.query.module as string;
    const action : string = req.query.action as string;
    const field : string = req.query.field as string;
    // The field goes into the SQL as a column name: only plain identifiers.
    if (field != undefined && field != "" && field != "undefined" && !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(field)) {
        logger.debug(`getModuleCountData - Invalid field: ${String(field).slice(0, 80)}`, "|", reqInfo.ip);
        return res.status(400).send({status: "error", message: "Invalid field"});
    }

    if (module == "payments" && action == "serverBalance") {
        // An asset: what comes in is written as debit, the opposite of a person's balance.
        const data = 0 - await getBalance(req.hostname, 1000);
        return res.status(200).send({total: data, field: data});
    }
    if (module == "payments" && action == "unpaidTransactions") {
        const data = await getUnpaidTransactionsBalance();
        return res.status(200).send({total: data, field: data});
    }
    if (module == "logger" && action == "countWarning") {
        const { total } = getLogGroups(0, 0, "desc", "date", "", [{ field: "severity", value: "WARN||ERROR" }]);
        return res.status(200).send({total, field: total});
    }
    if (module == "relay" && action == "countSynced") {
        // The total may be an information_schema estimate on a table this size:
        // the flag rides along so the card can show it as approximate.
        const relayRows = await dbCountTableRows(module);
        return res.status(200).send({total: relayRows.count, approximate: relayRows.approximate, field: (eventStore?.eventIndex?.size - eventStore?.pending?.size - eventStore?.pendingDelete?.size)  | 0});
    }

    if (action == "monthCount") {
        const count = await dbCountMonthModuleData(module, field);
        return res.status(200).send({data: count});
    }

    if (action == "bucketCount") {
        const bucketParam = (req.query.bucket || "month").toString();
        const bucket = (["day", "week", "month", "year"] as const).find(option => option == bucketParam) || "month";
        const { rows, before } = await dbCountBucketModuleData(module, field, bucket);
        return res.status(200).send({data: rows, before, bucket, today: dayKey(new Date())});
    }

    if (field != "" && field != undefined && field != 'undefined') {
        const countField = await dbCountModuleData(module, field);
        const countTotal = await dbCountTableRows(module);
        return res.status(200).send({total: countTotal.count, approximate: countTotal.approximate, field: countField});
    }
    
    logger.debug(`getModuleCountData - Data retrieved succesfully`, "|", reqInfo.ip);
    return res.status(200).send({total: 0, field: 0});
}

const moderateDBRecord = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`moderateDBRecord - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }
  
    // Check if current module is enabled
    if (!isModuleEnabled("admin", "")) {
        logger.debug(`moderateDBRecord - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    // Check if authorization header is valid
    const eventHeader = await parseAuthHeader(req, "moderateDBRecord", true, true, true);
    if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);

    if (req.body.id === "" || req.body.id === null ||  req.body.id === undefined || 
        req.body.table === "" || req.body.table === null || req.body.table === undefined) {
        const result: ResultMessagev2 = {
            status: "error",
            message: "Invalid parameters",
        }
        return res.status(400).send(result);
    }

    // Don't show the user the real table names
    const table = moduleDataKeys[req.body.table];
    if (!table) {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invalid table name"
            };
        logger.debug(`updateDBRecord - Invalid table name`, "|", reqInfo.ip);
        return res.status(400).send(result);
    }

    logger.info(`moderateDBRecord - ${req.method} ${req.path}`, "|", reqInfo.ip, "|", req.body.id, "|");

    await moderateFile(table, req.body.id, "");

    return res.status(200).send({status: "success", message: "Moderation request sent"});

}

const banDBRecord = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`banDBRecord - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    // Check if current module is enabled
    if (!isModuleEnabled("admin", "")) {
        logger.debug(`banDBRecord - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    // Check if authorization header is valid
    const eventHeader = await parseAuthHeader(req, "banDBRecord", true, true, true);
    if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);
    
    if (req.body.id === "" || 
        req.body.id === null || 
        req.body.id === undefined || 
        req.body.table === "" ||
        req.body.table === null ||
        req.body.table === undefined) {
            const result: ResultMessagev2 = {
                status: "error",
                message: "Invalid parameters",
            }
        return res.status(400).send(result);
    }

    logger.info(`banDBRecord - ${req.method} ${req.path}`, "|", reqInfo.ip, "|", req.body.id, "|", req.body.table);

    // The category replaces the old "reason cannot be empty" rule: it is the
    // closed set the ban dialog offers, so bans can be grouped and filtered by
    // type. The comment stays optional.
    const banCategory = typeof req.body.category === "string" ? req.body.category.trim().toUpperCase() : "";
    if (!banCategoryNames.includes(banCategory)) {
        const result: ResultMessagev2 = {
            status: "error",
            message: "A ban needs one of these categories: " + banCategoryNames.join(", "),
        }
        logger.debug(`banDBRecord - Ban rejected, invalid category: ${banCategory}`, "|", reqInfo.ip);
        return res.status(400).send(result);
    }

    // Don't show the user the real table names
    const table = moduleDataKeys[req.body.table];
	if (!table) {
        const result : ResultMessagev2 = {
            status: "error",
            message: "Invalid table name"
            };
        logger.debug(`banDBRecord - Invalid table name`, "|", reqInfo.ip);
        return res.status(400).send(result);
    }

    // Attribution: banEntity writes its own audit row, and without these it would
    // be filed under "system" instead of the admin who pressed the button.
    req.body.id = await rowOf(table, req.body.id);
    const banResult = await banEntity(req.body.id, table, req.body.reason || "", eventHeader.pubkey, "admin", banCategory);

    if (banResult.status == "error") {
        logger.error(`banDBRecord - Failed to ban record`, "|", reqInfo.ip);
        return res.status(500).send({status: "error", message: banResult.message});
    }

    // Deleting the object is a separate action from banning it, and the ban is
    // what protects the server: a storage failure here is reported in the message
    // and never turns a successful ban into an error. Only media files have
    // objects to delete.
    let deleteMessage = "";
    if (req.body.deleteContent == true && table == "mediafiles") {
        const deleteResult = await deleteBannedObjects(req.body.id, eventHeader.pubkey, "admin", req.body.reason || banCategory);
        deleteMessage = ` ${deleteResult.message}`;
        if (deleteResult.failed > 0) {
            logger.warn(`banDBRecord - Record banned but ${deleteResult.failed} object(s) not deleted`, "|", reqInfo.ip);
        }
    }

    // CSAM and SERVICE_ABUSE also ban whoever uploaded it (pubkey and IP) and
    // quarantine the rest of their files. Other categories stop at the file.
    let cascadeMessage = "";
    if (table == "mediafiles") {
        const cascade = await cascadeMediaBan(Number(req.body.id), banCategory, req.body.reason || "", eventHeader.pubkey);
        if (cascade) cascadeMessage = ` ${cascade.message}`;
        await followContagion([Number(req.body.id)], "banned", 1, req.hostname);
    }

    logger.info(`banDBRecord - Record banned succesfully`, "|", reqInfo.ip);
    return res.status(200).send({status: "success", message: banResult.message + deleteMessage + cascadeMessage});
        
}

// The audit layer exports getNotificationStatusBulk(origintable, ids) from
// lib/audit/core. The specifier is held in a variable so this compiles and runs
// on installations where that module (or its table) isn't there yet: the import
// fails, we fall back to the bridge reader, and the worst case is a gallery with
// no notification badges.
// Pending, once that layer settles its schema: read the delivery state only from
// rows with notified = 1, or audit-only events would show up as "not notified".
const auditCorePath = "../lib/audit/core.js";

// Maps a moderation write to its audit event type. Fields that aren't moderation
// decisions (comments, username, ...) return "" and are not recorded: the event
// vocabulary is closed and inventing names would fragment the timeline.
const moderationEventType = (field: string, value: string | number): string => {

    const on = String(value) === "1";

    switch (field) {
        case "checked":    return on ? "checked_set" : "checked_unset";
        case "active":     return on ? "activated" : "deactivated";
        case "nsfw":       return on ? "nsfw_set" : "nsfw_unset";
        case "visibility": return "visibility_changed";
        default:           return "";
    }
};

/**
 * Reads the columns an audit entry needs before they are overwritten.
 *
 * previous_value has to be the value that was actually there. Taking it from the
 * request would only record what the client asked for, which is the one thing we
 * already know.
 *
 * @param table - Real table name.
 * @param fields - Columns whose previous value matters.
 * @param ids - Rows about to change.
 * @returns Map of row id to its pre-update row, empty when it can't be read.
 */
const readModerationSnapshot = async (table: string, fields: string[], ids: number[]): Promise<Record<string, Record<string, unknown>>> => {

    const snapshot: Record<string, Record<string, unknown>> = {};
    if (ids.length === 0 || fields.length === 0) return snapshot;

    // pubkey and the hash make the trail answerable by uploader and by blob, and
    // they cost nothing here since the row is already being read.
    const extra = table === "mediafiles" ? ["pubkey", "original_hash"] : [];

    try {
        const rows = await dbMultiSelect(["id", ...fields, ...extra],
                                        table,
                                        `id IN (${ids.map(() => "?").join(",")})`,
                                        ids,
                                        false);
        for (const row of rows) snapshot[String(row.id)] = row;
    } catch (error) {
        logger.error(`readModerationSnapshot - Could not read the previous values of ${table}: ${error}`);
    }

    return snapshot;
};

/**
 * The pubkey and the blob hash of the objects a set of `banned` rows points at.
 *
 * A `banned` row is a pointer, so an entry about it has to be recorded against
 * the file or the user it refers to: that is where a timeline is read from, and
 * on a CSAM filing the hash is the part that identifies what was reported. Two
 * queries at most whatever the size of the batch.
 *
 * @param origins - originid / origintable pairs read from the `banned` table.
 * @returns Map of "origintable:originid" to its pubkey and hash, empty on error.
 */
const readBannedOriginKeys = async (origins: { originid: string; origintable: string }[]): Promise<Record<string, { pubkey: string; filehash: string }>> => {

    const keys: Record<string, { pubkey: string; filehash: string }> = {};

    const idsOf = (originTable: string): number[] => {
        const ids = origins.filter(origin => origin.origintable == originTable)
                           .map(origin => Number(origin.originid))
                           .filter(id => Number.isInteger(id) && id > 0);
        return [...new Set(ids)];
    };

    try {
        const mediaIds = idsOf("mediafiles");
        if (mediaIds.length > 0) {
            const rows = await dbMultiSelect(["id", "pubkey", "original_hash"], "mediafiles", `id IN (${mediaIds.map(() => "?").join(",")})`, mediaIds, false);
            for (const row of rows) keys[`mediafiles:${row.id}`] = { pubkey: String(row.pubkey || ""), filehash: String(row.original_hash || "") };
        }
    } catch (error) {
        logger.error(`readBannedOriginKeys - Could not read the media origins of ${origins.length} ban(s): ${error}`);
    }

    try {
        const userIds = idsOf("registered");
        if (userIds.length > 0) {
            const rows = await dbMultiSelect(["id", "hex"], "registered", `id IN (${userIds.map(() => "?").join(",")})`, userIds, false);
            for (const row of rows) keys[`registered:${row.id}`] = { pubkey: String(row.hex || ""), filehash: "" };
        }
    } catch (error) {
        logger.error(`readBannedOriginKeys - Could not read the user origins of ${origins.length} ban(s): ${error}`);
    }

    return keys;
};

/**
 * Records one moderation change in the audit log.
 *
 * A logging failure never aborts the moderation that was already applied, but a
 * change with no trace is exactly what this exists to prevent, so every miss is
 * written to the application log.
 *
 * @param event - The audit event to record.
 */
const recordModerationEvent = async (event: AuditEvent): Promise<void> => {

    try {
        const auditCore = await import(auditCorePath);
        if (typeof auditCore.logAuditEvent !== "function") {
            logger.warn(`recordModerationEvent - audit core exports no logAuditEvent, ${event.eventtype} on ${event.origintable}:${event.originid} goes unrecorded`);
            return;
        }
        const result = await auditCore.logAuditEvent(event);
        if (result && result.status === "error") {
            logger.error(`recordModerationEvent - Could not record ${event.eventtype} on ${event.origintable}:${event.originid}: ${result.message}`);
        }
    } catch (error) {
        logger.error(`recordModerationEvent - Could not record ${event.eventtype} on ${event.origintable}:${event.originid}: ${error}`);
    }
};

const normaliseNotificationStatus = (bulk: Record<string, unknown>): Record<string, notificationStatusRow> => {

    const result: Record<string, notificationStatusRow> = {};

    for (const [key, value] of Object.entries(bulk)) {
        if (!value || typeof value !== "object") continue;
        const row = value as Partial<notificationStatusRow>;
        result[key] = {
            id: Number(row.id) || 0,
            status: String(row.status || ""),
            attempts: Number(row.attempts) || 0,
            lasterror: String(row.lasterror || ""),
        };
    }

    return result;
};

const getNotificationStatus = async (origintable: string, ids: number[]): Promise<Record<string, notificationStatusRow>> => {

    try {
        const auditCore = await import(auditCorePath);
        if (typeof auditCore.getNotificationStatusBulk === "function") {
            const bulk = await auditCore.getNotificationStatusBulk(origintable, ids);
            // The contract only promises "a map by id", so take either a Map or
            // a plain object and coerce the fields we render.
            if (bulk instanceof Map) return normaliseNotificationStatus(Object.fromEntries(bulk));
            if (bulk && typeof bulk === "object") return normaliseNotificationStatus(bulk);
        }
        logger.debug(`getNotificationStatus - audit core exports no getNotificationStatusBulk, falling back to the bridge reader`);
    } catch (error) {
        logger.debug(`getNotificationStatus - audit core not available, falling back to the bridge reader`);
    }

    return await dbSelectNotificationStatusBulk(origintable, ids);
};

/**
 * Dismisses the reports of some files: they were looked at and the files stay.
 * Body: { ids: ids of the files }.
 */
const dismissReports = async (req: Request, res: Response): Promise<Response> => {

    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned) {
        logger.debug(`dismissReports - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }
    if (!isModuleEnabled("admin", req.hostname)) {
        logger.info(`dismissReports - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }
    const eventHeader = await parseAuthHeader(req, "dismissReports", true, true, true);
    if (eventHeader.status !== "success") return res.status(401).send({"status": eventHeader.status, "message": eventHeader.message});
    setAuthCookie(res, eventHeader.authkey);

    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number) : [];
    if (ids.length == 0 || ids.length > 500 || ids.some((id: number) => !Number.isInteger(id) || id <= 0)) return res.status(400).send({"status": "error", "message": "Between 1 and 500 files"});
    const { dismissed, left } = await dismissFileReports(ids);
    for (const report of dismissed) await recordModerationEvent({eventtype: "checked_set", origintable: "events", originid: report, actor: eventHeader.pubkey, source: "admin", tenant: req.hostname, pubkey: "", previous_value: 0, new_value: 1, reason: "Report dismissed"});
    logger.info(`dismissReports - ${dismissed.length} report(s) dismissed, ${left} left open for another file |`, reqInfo.ip);
    return res.status(200).send({"status": "success", "message": `${dismissed.length} dismissed`, "dismissed": dismissed.length, "left": left});
};

/**
 * Retrieves a page of media files for the moderation gallery.
 *
 * @param req - The request object. Query: status, mimetype, pubkey (or a name, or a file), cursor, limit (0 = metadata only), order, facets, count.
 * @param res - The response object.
 * @returns A promise that resolves to the response object.
 */
/**
 * Video for the moderation views. Regular files redirect to the normal media
 * URL; fragmented MP4s, which Chrome often renders black, are served as a
 * remuxed copy so the reviewer sees what was uploaded.
 */
const getModerationVideoPreview = async (req: Request, res: Response): Promise<Response | void> => {

    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`getModerationVideoPreview - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    if (!isModuleEnabled("admin", "")) {
        logger.debug(`getModerationVideoPreview - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    const eventHeader = await parseAuthHeader(req, "getModerationVideoPreview", true, true, true);
    if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}

    const pubkey = String(req.params.pubkey || "");
    const filename = String(req.params.filename || "");
    if (!/^[A-Za-z0-9._-]{1,200}$/.test(filename) || filename.includes("..") || !/^[A-Za-z0-9]{0,100}$/.test(pubkey)) {
        return res.status(400).send({"status": "error", "message": "Invalid filename"});
    }

    const original = `/api/v2/media/${encodeURIComponent(pubkey)}/${encodeURIComponent(filename)}`;

    const filePath = await getFilePath(filename);
    if (filePath == "" || /^https?:\/\//.test(filePath) || !(await isFragmentedMp4(filePath))) {
        return res.redirect(302, original);
    }

    const preview = await getRemuxedPreview(filePath, filename);
    if (preview == "") return res.redirect(302, original);

    return res.sendFile(preview, { headers: { "Cache-Control": "private, no-store", "Content-Type": "video/mp4" } });
};

const getMediaModerationData = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`getMediaModerationData - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    // Check if current module is enabled
    if (!isModuleEnabled("admin", "")) {
        logger.debug(`getMediaModerationData - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    logger.debug(`getMediaModerationData - ${req.method} ${req.path}`, "|", reqInfo.ip);

    // Check if authorization header is valid
    const eventHeader = await parseAuthHeader(req, "getMediaModerationData", true, true, true);
    if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);

    // Facets (active, checked, nsfw, banned: 1 | 0 | any). Old clients still send
    // status=<bucket>, which maps to its facets; unknown buckets fall back to the
    // pending queue, the default view. A malformed facet is an error, not "any".
    const conditions = parseMediaModerationFacets(req.query as Record<string, unknown>);
    if (conditions === null) {
        logger.debug(`getMediaModerationData - Invalid facet filter`, "|", reqInfo.ip);
        return res.status(400).send({"status": "error", "message": "Invalid filter, active/checked/nsfw/banned must be 1, 0 or any"});
    }

    // Mimetype. An exact type, a "image/*" style group, or "visual" (the
    // gallery's image-or-video lens, resolved in mediaModerationWhere).
    const requestedMimetype = typeof req.query.mimetype === "string" ? req.query.mimetype : "";
    const mimetype = requestedMimetype === "visual" || /^[a-zA-Z0-9.+-]+\/([a-zA-Z0-9.+-]+|\*)$/.test(requestedMimetype) ? requestedMimetype : "";
    if (requestedMimetype != "" && mimetype == "") {
        logger.debug(`getMediaModerationData - Invalid mimetype filter: ${requestedMimetype}`, "|", reqInfo.ip);
        return res.status(400).send({"status": "error", "message": "Invalid mimetype filter"});
    }

    // Whose files, or which file. What can't be read is an error, not "no filter at all".
    const target = await findModerationTarget(typeof req.query.pubkey === "string" ? req.query.pubkey : "");
    if (target === null) {
        logger.debug(`getMediaModerationData - Invalid search`, "|", reqInfo.ip);
        return res.status(400).send({"status": "error", "message": "Not a name, a pubkey or a file"});
    }

    // Upload date window. Both ends optional and inclusive; the shape is checked
    // here so the SQL layer only ever sees a well formed day or nothing. The
    // calendar validity (2026-02-31) is MySQL's problem: an impossible day just
    // matches nothing.
    const parseDay = (value: unknown): string | null => {
        if (value === undefined) return "";
        if (typeof value !== "string" || value.trim() === "") return "";
        return /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? value.trim() : null;
    };
    const since = parseDay(req.query.since);
    const until = parseDay(req.query.until);
    if (since === null || until === null) {
        logger.debug(`getMediaModerationData - Invalid date filter`, "|", reqInfo.ip);
        return res.status(400).send({"status": "error", "message": "Invalid date filter, expected YYYY-MM-DD"});
    }

    // Ban category, one of the closed set or nothing.
    const requestedCategory = typeof req.query.category === "string" ? req.query.category.trim().toUpperCase() : "";
    if (requestedCategory != "" && !banCategoryNames.includes(requestedCategory)) {
        logger.debug(`getMediaModerationData - Invalid category filter: ${requestedCategory}`, "|", reqInfo.ip);
        return res.status(400).send({"status": "error", "message": "Invalid category filter"});
    }
    // Only meaningful for banned files; dropped otherwise so it can't empty a "not banned" view.
    const category = conditions.banned == "1" ? requestedCategory : "";

    // Only the files with a report nobody has handled.
    const open = await readOpenReports(req.query.reported === "1");
    const reported = req.query.reported === "1" ? [...open.files.keys()] : undefined;

    const filters : mediaModerationFilters = {...conditions, mimetype, ...target, since, until, category, reported};
    const cursor = Number(req.query.cursor) || 0;
    const limitRaw = Number(req.query.limit);
    // limit=0 is the metadata call: facets and count without touching a page.
    const limit = Number.isFinite(limitRaw) && limitRaw >= 0 ? limitRaw : 60;
    const sort = req.query.sort === "oldest" || req.query.sort === "largest" ? req.query.sort : "newest";
    const order = sort === "oldest" ? "ASC" : typeof req.query.order === "string" ? req.query.order : "DESC";
    const cursorSize = Number(req.query.cursorsize) || 0;

    const data = limit === 0 ? { rows: [] as Record<string, unknown>[] } : await dbSelectMediaModerationData(filters, cursor, limit, order, sort, cursorSize);

    if (data.rows.length > 0) {
        // Notification state for the page, in one lookup instead of one per tile.
        const notifications = await getNotificationStatus("mediafiles", data.rows.map(row => Number(row.id)));

        // A manual retry writes the auditlog row by id. The audit layer's status map
        // now carries that id, so this normally resolves nothing; it stays as the
        // safety net for any reader that doesn't supply one, and it only asks about
        // rows that could actually be retried (almost none in a healthy queue).
        const pendingRetry = Object.keys(notifications).filter(key => {
            const status = notifications[key].status;
            return notifications[key].id === 0 && status !== "" && status !== "sent";
        });
        if (pendingRetry.length > 0) {
            const retryTargets = await dbSelectNotificationStatusBulk("mediafiles", pendingRetry.map(key => Number(key)));
            for (const key of pendingRetry) {
                if (retryTargets[key] && retryTargets[key].id > 0) notifications[key].id = retryTargets[key].id;
            }
        }

        const opinions = await readOpinions(data.rows.map(row => Number(row.id)));
        for (const row of data.rows) {
            row.opinion = opinions.get(Number(row.id)) || "";
            row.notification = notifications[String(row.id)] || null;
            row.reports = open.files.get(Number(row.id)) || null;
        }
    }

    // Count and facets never ride with a page: both scan the whole predicate and
    // the grid must paint in the time a LIMIT takes. The gallery asks for them in
    // a parallel limit=0 call and fills the toolbar when they land.
    const total = req.query.count === "1" ? await dbCountMediaModeration(filters) : -1;
    const facets = req.query.facets === "1" ? await dbSelectMediaModerationFacets(filters) : undefined;

    logger.info(`getMediaModerationData - Data retrieved succesfully, facets: ${mediaModerationFacetTag(conditions)} | rows: ${data.rows.length} | total: ${total}`, "|", reqInfo.ip);
    return res.status(200).send({
        status: "success",
        message: "Moderation data retrieved succesfully",
        total,
        cursor,
        limit,
        rows: data.rows,
        facets,
    });

}

/**
 * Records the changes of a bulk action, in as few writes as the audit layer
 * allows. Same contract as recordModerationEvent: never aborts, every miss logged.
 *
 * @param events - The audit events to record, in order.
 */
const recordModerationEvents = async (events: AuditEvent[]): Promise<void> => {

    if (events.length === 0) return;

    try {
        const auditCore = await import(auditCorePath);
        if (typeof auditCore.logAuditEvents !== "function") {
            for (const event of events) await recordModerationEvent(event);
            return;
        }
        const result = await auditCore.logAuditEvents(events);
        if (result && result.status === "error") {
            logger.error(`recordModerationEvents - Could not record ${events[0].eventtype} on ${events.length} record(s) of ${events[0].origintable}: ${result.message}`);
        }
    } catch (error) {
        logger.error(`recordModerationEvents - Could not record ${events[0].eventtype} on ${events.length} record(s) of ${events[0].origintable}: ${error}`);
    }
};

/** Asks the AI model of a check something easy, to see if it answers. */
const tryModel = async (req: Request, res: Response): Promise<Response> => {

    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned) {
        logger.debug(`tryModel - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }
    if (!isModuleEnabled("admin", req.hostname)) {
        logger.info(`tryModel - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }
    const eventHeader = await parseAuthHeader(req, "tryModel", true, true, true);
    if (eventHeader.status !== "success") return res.status(401).send({"status": eventHeader.status, "message": eventHeader.message});
    setAuthCookie(res, eventHeader.authkey);

    const started = Date.now();
    const { answer, problem, right } = await tryAiModel(req.body?.use == "files" ? "files" : "people");
    if (answer == "") return res.status(502).send({"status": "error", "message": problem});
    return res.status(200).send({"status": "success", "message": `It answers in ${((Date.now() - started) / 1000).toFixed(1)} seconds${right ? "" : ", but not what was expected"}`});
};

/** What an admin decides about addresses in doubt (lib/doubts.ts): "fine", "off" with its reason, or "" to undo. */
const decideAddresses = async (req: Request, res: Response): Promise<Response> => {

    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned) {
        logger.debug(`decideAddresses - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }
    if (!isModuleEnabled("admin", req.hostname)) {
        logger.info(`decideAddresses - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }
    const eventHeader = await parseAuthHeader(req, "decideAddresses", true, true, true);
    if (eventHeader.status !== "success") return res.status(401).send({"status": eventHeader.status, "message": eventHeader.message});
    setAuthCookie(res, eventHeader.authkey);

    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number) : [];
    if (ids.length == 0 || ids.length > 500 || ids.some((id: number) => !Number.isInteger(id) || id <= 0)) return res.status(400).send({"status": "error", "message": "Between 1 and 500 addresses"});
    const decision = req.body.decision;
    if (decision !== "fine" && decision !== "off" && decision !== "") return res.status(400).send({"status": "error", "message": "Not a decision"});
    const reason = typeof req.body.reason == "string" ? req.body.reason.replace(/\s+/g, " ").trim().slice(0, 300) : "";
    if (decision == "off" && reason == "") return res.status(400).send({"status": "error", "message": "A reason is needed, they will see it"});

    const changed = await decideDoubts(ids, decision, reason);
    await recordModerationEvents(changed.map(({ id, hex, field, value }) => ({
        eventtype: moderationEventType(field, value), origintable: "registered", originid: String(id), actor: eventHeader.pubkey, source: "admin", tenant: req.hostname,
        pubkey: hex, ip: reqInfo.ip, previous_value: value == 1 ? 0 : 1, new_value: value, reason: reason || (decision == "" ? "Decision undone" : ""),
    })));
    logger.info(`decideAddresses - ${changed.length} of ${ids.length} addresses, ${decision || "undone"} |`, reqInfo.ip);
    if (changed.length == 0) return res.status(409).send({"status": "error", "message": "Nothing changed. Somebody may have decided already, reload the page"});
    return res.status(200).send({"status": "success", "message": `${changed.length} changed`, "ids": changed.map(change => change.id)});
};

/**
 * Applies one moderation action to several records at once.
 *
 * The gallery selects dozens of files at a time, one request per file would
 * burn the rate limit before the batch is done. Field and table go through the
 * same allowlists updateDBRecord uses, and banning is delegated to banEntity.
 *
 * `reported` is the third special field, next to `banned` and `nsfw`: it marks
 * rows of the `banned` table as filed with an authority, and `value` carries the
 * reference of that filing for the whole selection.
 *
 * @param req - The request object. Body: table, ids, field, value and reason (bans only).
 * @param res - The response object.
 * @returns A promise that resolves to the response object.
 */
const bulkModerateRecords = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`bulkModerateRecords - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    // Check if current module is enabled
    if (!isModuleEnabled("admin", "")) {
        logger.debug(`bulkModerateRecords - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    logger.info(`bulkModerateRecords - ${req.method} ${req.path}`, "|", reqInfo.ip);
    res.setHeader('Content-Type', 'application/json');

    // Check if authorization header is valid
    const eventHeader = await parseAuthHeader(req, "bulkModerateRecords", true, true, true);
    if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);

    // Check if the request has the required parameters
    if (!req.body.table || !req.body.field || !Array.isArray(req.body.ids) || req.body.ids.length === 0) {
        logger.debug(`bulkModerateRecords - Invalid parameters`, "|", reqInfo.ip);
        return res.status(400).send({"status": "error", "message": "Invalid parameters"});
    }

    // One batch, one bite. Bigger selections come back as more requests.
    if (req.body.ids.length > 500) {
        logger.debug(`bulkModerateRecords - Too many records in a single batch: ${req.body.ids.length}`, "|", reqInfo.ip);
        return res.status(400).send({"status": "error", "message": "Too many records in a single batch (max 500)"});
    }

    const eventIds : string[] = req.body.table == "eventsData" ? req.body.ids.filter((id: unknown) => typeof id == "string" && HEX64.test(id)) : [];
    const ids : number[] = [...req.body.ids.map((id: string | number) => Number(id)), ...eventIds.length > 0 ? (await getEventRows(eventIds)).values() : []].filter((id: number) => Number.isInteger(id) && id > 0);
    if (ids.length === 0) {
        logger.debug(`bulkModerateRecords - No valid ids received`, "|", reqInfo.ip);
        return res.status(400).send({"status": "error", "message": "No valid ids received"});
    }

    // Don't show the user the real table names
    const table = moduleDataKeys[req.body.table];
    if (!table || !allowedTableNames.includes(table)) {
        logger.debug(`bulkModerateRecords - Invalid table name`, "|", reqInfo.ip);
        return res.status(400).send({"status": "error", "message": "Invalid table name"});
    }

    const field : string = String(req.body.field);
    const value = req.body.value;
    const failed : number[] = [];
    let processed = 0;

    // Ban / unban. It lives in its own table so it can't go through dbUpdate.
    if (field === "banned") {

        if (String(value) !== "0" && String(value) !== "1") {
            logger.debug(`bulkModerateRecords - Invalid value for banned field`, "|", reqInfo.ip);
            return res.status(400).send({"status": "error", "message": "Invalid value for banned field"});
        }

        // One category for the whole batch, same closed set as the single ban.
        const batchCategory = typeof req.body.category === "string" ? req.body.category.trim().toUpperCase() : "";
        if (String(value) === "1" && !banCategoryNames.includes(batchCategory)) {
            logger.debug(`bulkModerateRecords - Ban rejected, invalid category: ${batchCategory}`, "|", reqInfo.ip);
            return res.status(400).send({"status": "error", "message": "A ban needs one of these categories: " + banCategoryNames.join(", ")});
        }

        // banEntity / unbanEntity record their own audit event, so the only thing
        // needed here is the attribution: without actor and source the ban would
        // land in the log as "system".
        // Serve cache of the whole batch dropped in one pass at the end.
        const purgeLater : string[] = [];
        for (const id of ids) {
            const result = String(value) === "1"
                            ? await banEntity(id, table, req.body.reason || "", eventHeader.pubkey, "admin", batchCategory, purgeLater)
                            : await unbanEntity(id, table, eventHeader.pubkey, "admin", purgeLater);
            if (result.status === "error") {
                logger.warn(`bulkModerateRecords - Failed to ban record ${id}: ${result.message}`, "|", reqInfo.ip);
                failed.push(id);
                continue;
            }
            // Same cascade as the single ban. Uploaders shared by several files of
            // the batch are banned once; the later passes find them already banned.
            if (String(value) === "1" && table === "mediafiles") {
                await cascadeMediaBan(id, batchCategory, req.body.reason || "", eventHeader.pubkey);
            }
            processed++;
        }
        // Banned files leave the CDN as well; unbanned ones only need the serve flag dropped.
        if (purgeLater.length > 0 && String(value) === "1") await purgeServedFiles([...new Set(purgeLater)], { priority: 1, csam: batchCategory == "CSAM" });
        else if (purgeLater.length > 0) await redisCore.delByFilenames([...new Set(purgeLater)]);

    } else if (field === "nsfw") {

        // nsfw is a real column, but it is never written alone: flagging a file
        // is a review decision, so checked goes to 1 with it. Both in the same
        // UPDATE so the pair can't come apart halfway through a 200 file batch. visibility is left alone on purpose,
        // that switch belongs to the uploader.
        if (String(value) !== "0" && String(value) !== "1") {
            logger.debug(`bulkModerateRecords - Invalid value for nsfw field`, "|", reqInfo.ip);
            return res.status(400).send({"status": "error", "message": "Invalid value for nsfw field"});
        }

        // Only mediafiles carries these columns.
        if (table !== "mediafiles") {
            logger.debug(`bulkModerateRecords - nsfw is only available for media files, table: ${table}`, "|", reqInfo.ip);
            return res.status(400).send({"status": "error", "message": "nsfw is only available for media files"});
        }

        const nsfwFields = mediaModerationNsfwFields[String(value)];

        // Same allowlist gate the plain field path goes through, applied to each
        // of the two columns this action writes.
        for (const [nsfwField, nsfwValue] of Object.entries(nsfwFields)) {
            const nsfwRule = allowedFieldNamesAndValues.find(e => e.field === nsfwField);
            const nsfwAllowedValues = (nsfwRule?.values || []) as (string | number)[];
            if (!allowedFieldNames.includes(nsfwField) || !nsfwRule || !nsfwAllowedValues.includes(nsfwValue)) {
                logger.debug(`bulkModerateRecords - nsfw would write a field that is not allowed: ${nsfwField}`, "|", reqInfo.ip);
                return res.status(400).send({"status": "error", "message": "Invalid field name"});
            }
        }

        // Read before writing: the flag each row had is the previous_value.
        const snapshot = await readModerationSnapshot(table, ["nsfw"], ids);

        // One UPDATE and one audit INSERT for the batch, not a pair per row.
        const updated = new Set(await dbUpdateByIds(table, { ...nsfwFields }, ids));
        const events : AuditEvent[] = [];

        for (const id of ids) {
            if (!updated.has(id)) {
                logger.warn(`bulkModerateRecords - Failed to update record ${id}`, "|", reqInfo.ip);
                failed.push(id);
                continue;
            }
            processed++;

            const before = snapshot[String(id)];
            events.push({
                eventtype: moderationEventType("nsfw", value),
                origintable: table,
                originid: String(id),
                actor: eventHeader.pubkey,
                source: "admin",
                tenant: req.hostname,
                pubkey: before ? String(before.pubkey || "") : "",
                ip: reqInfo.ip,
                filehash: before ? String(before.original_hash || "") : "",
                previous_value: before ? String(before.nsfw) : "",
                new_value: String(nsfwFields.nsfw),
                reason: req.body.reason || "",
            });
        }

        await recordModerationEvents(events);

    } else if (field == "reported") {

        // Reporting adds to the ban, it does not replace it: the object stays
        // banned and `active` is not touched here.
        if (table != "banned") {
            logger.debug(`bulkModerateRecords - reported is only available for banned objects, table: ${table}`, "|", reqInfo.ip);
            return res.status(400).send({"status": "error", "message": "reported is only available for banned objects"});
        }

        // One reference for the whole batch: a filing covers several objects at
        // once and all of them have to point back to the same one.
        const reference = typeof value == "string" ? value.trim() : "";
        if (reference == "" || reference.length > 150) {
            logger.debug(`bulkModerateRecords - Report rejected, reference of ${reference.length} character(s)`, "|", reqInfo.ip);
            return res.status(400).send({"status": "error", "message": "A report needs a reference of 1 to 150 characters"});
        }

        // UTC, like auditlog and unlike getNewDate(), which returns the local time
        // of the box. One instant for the whole batch, because it was one filing.
        const reportedDate = new Date().toISOString().slice(0, 19).replace("T", " ");

        // reported comes back formatted so it stays the UTC text that is stored: a
        // raw datetime arrives as a Date and gets reinterpreted on the way out.
        const snapshot = await readModerationSnapshot(table, ["DATE_FORMAT(reported, '%Y-%m-%d %H:%i:%s') as reported", "reportref", "originid", "origintable"], ids);
        const originKeys = await readBannedOriginKeys(Object.values(snapshot).map(row => ({originid: String(row.originid || ""), origintable: String(row.origintable || "")})));

        for (const id of ids) {

            const before = snapshot[String(id)];
            const update = await dbUpdate(table, {"reported": reportedDate, "reportref": reference}, ["id"], [id]);
            if (!update) {
                logger.warn(`bulkModerateRecords - Failed to mark record ${id} as reported`, "|", reqInfo.ip);
                failed.push(id);
                continue;
            }
            processed++;

            // This row is the proof, the column of `banned` is convenience: it is
            // recorded against the reported object so it shows up in its timeline.
            const origin = before ? originKeys[`${before.origintable}:${before.originid}`] : undefined;
            await recordModerationEvent({
                eventtype: "reported",
                origintable: before ? String(before.origintable) : table,
                originid: before ? String(before.originid) : String(id),
                actor: eventHeader.pubkey,
                source: "admin",
                tenant: req.hostname,
                pubkey: origin ? origin.pubkey : "",
                ip: reqInfo.ip,
                filehash: origin ? origin.filehash : "",
                // A second filing over the same object keeps the first date here
                // rather than claiming it had never been reported.
                previous_value: before && before.reported ? String(before.reported) : "not reported",
                new_value: reportedDate,
                reason: reference,
                details: {banid: id, previous_reference: before && before.reportref ? String(before.reportref) : ""},
            });
        }

    } else {

        // Check if the provided field name is allowed.
        if (!allowedFieldNames.includes(field) || !allowedFieldNamesAndValues.some(e => e.field === field)) {
            logger.debug(`bulkModerateRecords - Invalid field name: ${field}`, "|", reqInfo.ip);
            return res.status(400).send({"status": "error", "message": "Invalid field name"});
        }

        // Redis index fields (filename, domain, ...) are not moderation flags,
        // rewriting them in bulk would desync the cache.
        if (moduleDataIndex[req.body.table] === field) {
            logger.debug(`bulkModerateRecords - Field ${field} cannot be updated in bulk`, "|", reqInfo.ip);
            return res.status(400).send({"status": "error", "message": `Field ${field} cannot be updated in bulk`});
        }

        if (value === "" || value === null || value === undefined) {
            logger.debug(`bulkModerateRecords - ${field} cannot be empty`, "|", reqInfo.ip);
            return res.status(400).send({"status": "error", "message": field + " cannot be empty."});
        }

        // Flag fields only accept their declared values. Those can be numbers
        // (0/1 switches) or a set of strings (auditlog.status), so check both
        // forms before rejecting.
        const fieldRule = allowedFieldNamesAndValues.find(e => e.field === field);
        const allowedValues = (fieldRule?.values || []) as (string | number)[];
        const freeform = allowedValues.includes("string") || allowedValues.includes("number");
        if (fieldRule && !freeform && !allowedValues.includes(Number(value)) && !allowedValues.includes(String(value))) {
            logger.debug(`bulkModerateRecords - Invalid value for field ${field}: ${value}`, "|", reqInfo.ip);
            return res.status(400).send({"status": "error", "message": `Invalid value for field ${field}`});
        }

        // Only moderation flags produce an audit event; the snapshot is skipped
        // entirely for anything else.
        const eventtype = moderationEventType(field, value);
        const snapshot = eventtype !== "" ? await readModerationSnapshot(table, [field], ids) : {};

        // One UPDATE and one audit INSERT for the batch, not a pair per row.
        const updated = new Set(await dbUpdateByIds(table, { [field]: value }, ids));
        if (table === "events" && field === "active") await applyEventsActive([...updated], Number(value) == 1);
        if (table === "events" && field === "checked") await applyEventsChecked([...updated], Number(value) == 1);
        const events : AuditEvent[] = [];

        for (const id of ids) {
            if (!updated.has(id)) {
                logger.warn(`bulkModerateRecords - Failed to update record ${id}`, "|", reqInfo.ip);
                failed.push(id);
                continue;
            }
            processed++;

            if (eventtype === "") continue;
            const before = snapshot[String(id)];
            events.push({
                eventtype,
                origintable: table,
                originid: String(id),
                actor: eventHeader.pubkey,
                source: "admin",
                tenant: req.hostname,
                pubkey: before ? String(before.pubkey || "") : "",
                ip: reqInfo.ip,
                filehash: before ? String(before.original_hash || "") : "",
                previous_value: before ? String(before[field]) : "",
                new_value: String(value),
                reason: req.body.reason || "",
            });
        }

        await recordModerationEvents(events);

        if (table === "mediafiles" && servingFields.includes(field)) void purgeUnservableByIds([...updated]);
        if (table === "registered" && updated.size > 0) await clearAddressCache(await dbMultiSelect(["username", "domain"], table, `id IN (${[...updated].map(() => "?").join(",")})`, [...updated], false) as { username: string, domain: string }[]);

        // Same cache refresh updateDBRecord does for the ips table.
        if (table === "ips") {
            const ipRows = await dbMultiSelect(["ip", "checked", "active"], table, `id IN (${ids.map(() => "?").join(",")})`, ids, false);
            for (const ipData of ipRows) {
                await redisCore.hashSet(`ips:${ipData.ip}`, {
                    checked: ipData.checked.toString(),
                    active: ipData.active.toString()
                });
            }
        }
    }

    // Files of the same uploaders that changed along with these.
    if (table === "mediafiles" && processed > 0) await dropPendingCount();
    const follow = table === "mediafiles" && processed > 0
                    ? await followContagion(ids.filter(id => !failed.includes(id)), field, value, req.hostname)
                    : { released: [], held: [] };

    const copies = table === "mediafiles" && processed > 0
                    ? await changeCopies(ids.filter(id => !failed.includes(id)), field, value, eventHeader.pubkey, req.hostname, reqInfo.ip, req.body.reason || "")
                    : [];

    if (processed === 0) {
        logger.error(`bulkModerateRecords - Failed to apply ${field} to ${ids.length} records`, "|", reqInfo.ip);
        return res.status(500).send({"status": "error", "message": `Failed to update ${ids.length} records`, "processed": 0, "failed": failed});
    }

    logger.info(`bulkModerateRecords - ${field} set to ${value} on ${processed} records from ${req.body.table}, ${failed.length} failed`, "|", reqInfo.ip);
    return res.status(200).send({
        status: "success",
        message: failed.length === 0 ? `${processed} records updated succesfully` : `${processed} records updated, ${failed.length} failed`,
        processed,
        failed,
        released: follow.released,
        held: follow.held,
        copies,
    });

}

/**
 * Reports whether the stored object of each selected ban is still on storage.
 *
 * This cannot be a column of the `banned` query: it is a filesystem stat or a
 * remote HEAD, one per row. The table paints from SQL and fills this in
 * afterwards for the rows the operator can actually see, so a page of 25 costs
 * 25 storage calls and never blocks the render.
 */
const getBannedObjectStatus = async (req: Request, res: Response): Promise<Response> => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.debug(`getBannedObjectStatus - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

	// Check if current module is enabled
	if (!isModuleEnabled("admin", "")) {
		logger.debug(`getBannedObjectStatus - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	// Check if authorization header is valid
	const eventHeader = await parseAuthHeader(req, "getBannedObjectStatus", true, true, true);
	if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
	setAuthCookie(res, eventHeader.authkey);

	if (Array.isArray(req.body.ids) == false || req.body.ids.length == 0) {
		return res.status(400).send({status: "error", message: "Invalid parameters"});
	}

	// A page of the table, not the whole table: this is capped so a crafted
	// request cannot ask for thousands of storage calls in one go.
	const ids = req.body.ids.slice(0, 200).map((id: any) => Number(id)).filter((id: number) => id > 0);
	if (ids.length == 0) {
		return res.status(400).send({status: "error", message: "Invalid parameters"});
	}

	const objects: {[key: string]: boolean} = {};

	for (const banId of ids) {
		const banRecord = await dbMultiSelect(["originid", "origintable"], "banned", "id = ?", [banId], true);
		if (banRecord.length == 0 || banRecord[0].origintable != "mediafiles") continue;

		const fileRecord = await dbMultiSelect(["original_hash"], "mediafiles", "id = ?", [banRecord[0].originid], true);
		if (fileRecord.length == 0 || !fileRecord[0].original_hash) continue;

		try {
			const filePath = await getFilePath(fileRecord[0].original_hash);
			objects[String(banId)] = filePath != "";
		} catch (error) {
			logger.error(`getBannedObjectStatus - Cannot check storage for ban ${banId}: ${error}`, "|", reqInfo.ip);
			continue;
		}
	}

	return res.status(200).send({status: "success", message: `${Object.keys(objects).length} object(s) checked`, objects: objects});

}

/**
 * Deletes the stored object of one ban, from the banned objects view.
 *
 * Takes a `banned.id` because that is what the row in that table is keyed by;
 * the media file id is resolved from it. The record is never removed, only the
 * bytes, and `deleteBannedObjects` writes the audit row.
 */
const deleteBannedObject = async (req: Request, res: Response): Promise<Response> => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.debug(`deleteBannedObject - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

	// Check if current module is enabled
	if (!isModuleEnabled("admin", "")) {
		logger.debug(`deleteBannedObject - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	// Check if authorization header is valid
	const eventHeader = await parseAuthHeader(req, "deleteBannedObject", true, true, true);
	if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
	setAuthCookie(res, eventHeader.authkey);

	const banId = Number(req.body.id);
	if (!banId || banId < 1) {
		return res.status(400).send({status: "error", message: "Invalid parameters"});
	}

	const banRecord = await dbMultiSelect(["originid", "origintable", "reason"], "banned", "id = ?", [banId], true);
	if (banRecord.length == 0) {
		logger.debug(`deleteBannedObject - Ban not found: ${banId}`, "|", reqInfo.ip);
		return res.status(404).send({status: "error", message: "Ban not found"});
	}
	if (banRecord[0].origintable != "mediafiles") {
		return res.status(400).send({status: "error", message: "That ban has no stored object"});
	}

	const deleteResult = await deleteBannedObjects(Number(banRecord[0].originid), eventHeader.pubkey, "admin", banRecord[0].reason || "");

	logger.info(`deleteBannedObject - ban: ${banId} | ${deleteResult.message}`, "|", reqInfo.ip);

	return res.status(deleteResult.status == "error" ? 500 : 200).send({status: deleteResult.status, message: deleteResult.message});

}

/**
 * Deletes the stored objects of a selection of bans.
 *
 * Same shape as the report action of the banned objects view: one confirmation
 * for the whole selection. Every object still gets its own audit row, written by
 * deleteBannedObjects. Ids beyond the first 200 are dropped, same cap and same
 * reasoning as getBannedObjectStatus: this loops sequentially, and each ban can
 * itself fan out into several storage deletes (one per distinct filename sharing
 * the hash), so an uncapped array is an uncapped number of blocking storage calls.
 */
const deleteBannedObjectsBulk = async (req: Request, res: Response): Promise<Response> => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.debug(`deleteBannedObjectsBulk - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

	// Check if current module is enabled
	if (!isModuleEnabled("admin", "")) {
		logger.debug(`deleteBannedObjectsBulk - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	// Check if authorization header is valid
	const eventHeader = await parseAuthHeader(req, "deleteBannedObjectsBulk", true, true, true);
	if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
	setAuthCookie(res, eventHeader.authkey);

	if (Array.isArray(req.body.ids) == false || req.body.ids.length == 0) {
		return res.status(400).send({status: "error", message: "Invalid parameters"});
	}

	// Same cap as objectstatus: a page of the table, not the whole table.
	const ids = req.body.ids.slice(0, 200).map((id: any) => Number(id)).filter((id: number) => id > 0);
	if (ids.length == 0) {
		return res.status(400).send({status: "error", message: "Invalid parameters"});
	}

	let deleted = 0;
	let failed = 0;
	let skipped = 0;

	for (const banId of ids) {
		const banRecord = await dbMultiSelect(["originid", "origintable", "reason"], "banned", "id = ?", [banId], true);
		if (banRecord.length == 0 || banRecord[0].origintable != "mediafiles") {
			skipped++;
			continue;
		}
		const deleteResult = await deleteBannedObjects(Number(banRecord[0].originid), eventHeader.pubkey, "admin", banRecord[0].reason || "");
		deleted += deleteResult.deleted;
		failed += deleteResult.failed;
	}

	logger.info(`deleteBannedObjectsBulk - ${ids.length} ban(s) | deleted: ${deleted} | failed: ${failed} | skipped: ${skipped}`, "|", reqInfo.ip);

	return res.status(200).send({status: "success", message: `${deleted} object(s) deleted, ${failed} failed, ${skipped} without a stored object`});

}

/**
 * Changes the category of banned media files. The ban stays; leaving CSAM or
 * SERVICE_ABUSE undoes the uploader cascade, entering them runs it.
 * Body: { ids: number[] (mediafiles ids, max 200), category, reason? }
 */
const recategorizeBans = async (req: Request, res: Response): Promise<Response> => {

    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`recategorizeBans - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    if (!isModuleEnabled("admin", "")) {
        logger.debug(`recategorizeBans - Attempt to access a non-active module: admin | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    const eventHeader = await parseAuthHeader(req, "recategorizeBans", true, true, true);
    if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);

    const category = typeof req.body.category === "string" ? req.body.category.trim().toUpperCase() : "";
    if (!banCategoryNames.includes(category)) {
        return res.status(400).send({"status": "error", "message": "A ban needs one of these categories: " + banCategoryNames.join(", ")});
    }
    if (!Array.isArray(req.body.ids) || req.body.ids.length == 0 || req.body.ids.length > 200) {
        return res.status(400).send({"status": "error", "message": "Send between 1 and 200 ids"});
    }
    const ids: number[] = req.body.ids.map((id: unknown) => Number(id)).filter((id: number) => Number.isInteger(id) && id > 0);
    const reason = typeof req.body.reason === "string" ? req.body.reason.trim() : "";

    logger.info(`recategorizeBans - ${ids.length} file(s) to ${category}`, "|", reqInfo.ip);

    // Files of the same hash share the ban, so a hash done once is skipped.
    const doneHashes = new Set<string>();
    const failed: number[] = [];
    const messages: string[] = [];
    let processed = 0;
    for (const id of ids) {
        const row = await dbMultiSelect(["original_hash"], "mediafiles", "id = ?", [id], true);
        const hash = row.length > 0 ? String(row[0].original_hash || "") : "";
        if (hash && doneHashes.has(hash)) { processed++; continue; }
        try {
            const result = await recategorizeMediaBan(id, category, reason, eventHeader.pubkey);
            if (!result) { failed.push(id); continue; }
            if (hash) doneHashes.add(hash);
            messages.push(result.message);
            processed++;
        } catch (error) {
            logger.error(`recategorizeBans - File ${id} failed: ${error}`, "|", reqInfo.ip);
            failed.push(id);
        }
    }

    return res.status(failed.length > 0 && processed == 0 ? 400 : 200).send({
        "status": processed > 0 ? "success" : "error",
        "message": processed > 0 ? (ids.length == 1 ? messages[0] || "" : `${processed} file(s) moved to ${category}.`) : "No banned file among the selection",
        processed,
        failed,
    });
};

/**
 * Creates or fixes the Cloudflare WAF custom rules (banned list, relay skip) in the
 * zone of every served domain.
 *
 * @param req - The request object.
 * @param res - The response object.
 * @returns A promise that resolves to the response object.
 */
const applyCloudflareRules = async (req: Request, res: Response): Promise<Response> => {

    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.debug(`applyCloudflareRules - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    if (!isModuleEnabled("admin", "")) {
        logger.debug("applyCloudflareRules - Attempt to access a non-active module:", "admin", "|", "IP:", reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    res.setHeader("Content-Type", "application/json");
    const eventHeader = await parseAuthHeader(req, "applyCloudflareRules", true, true, true);
    if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message": eventHeader.message});}
    setAuthCookie(res, eventHeader.authkey);

    const domains = [String(getConfig(null, ["server", "host"]) || ""), ...getTenants().map(t => t.domain)];
    const result = await applyCloudflareWafRules(domains);
    // Cache purge is checked here too, so a token without it shows up next to the rules.
    const purge = await checkCloudflarePurge();
    for (const row of purge) {
        const found = result.results.find(r => r.domain == row.domain);
        if (found) Object.assign(found, { cachePurge: row.cachePurge });
        else result.results.push(Object.assign({ domain: row.domain, banRule: "", relayRule: "", error: "" }, { cachePurge: row.cachePurge }));
    }
    logger.info(`applyCloudflareRules - ${result.message}`, "|", reqInfo.ip);
    return res.status(result.status == "success" ? 200 : 502).send(result);
};

export { tryModel, decideAddresses, dismissReports,    serverStatus,
            serverInsights, relayStorage, serverBackups, findPeople,
            getModerationVideoPreview,
            applyCloudflareRules,
            serverUpdates,
            StopServer,
            resetUserPassword,
            updateDBRecord,
            deleteDBRecord,
            insertDBRecord,
            moderateDBRecord,
            updateSettings,
            updateSettingsFile,
            getModuleData,
            getModuleCountData,
            banDBRecord,
            getMediaModerationData,
            bulkModerateRecords,
            getBannedObjectStatus,
            deleteBannedObject,
            deleteBannedObjectsBulk,
            recategorizeBans
        };