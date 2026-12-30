import fastq, { queueAsPromised } from "fastq";
import { remoteEngineClassify } from "./remote.js";
import { localEngineClassify } from "./local.js";
import { askAboutFile, isModelSet, modelOf } from "./llm.js";
import { getFilePath } from "../storage/core.js";
import { emptyModerationCategory, ModerationCategory, ModerationJob } from "../../interfaces/moderation.js";
import { logger } from "../logger.js";
import { dbMultiSelect, dbUpdate } from "../database/core.js";
import { getFileUrl } from "../media.js";
import { getConfig } from "../config/core.js";
import { logAuditEvent } from "../audit/core.js";
import { getSuspectHold, isFlaggingVerdict, spreadContagion, HELD_REASON } from "./contagion.js";

// Create the fastq queue for moderation tasks
const moderationQueue: queueAsPromised<ModerationJob> = fastq.promise(moderationWorker, 1);

// An AI model can take minutes, so its opinions wait in a line of their own.
const opinionQueue: queueAsPromised<ModerationJob & { found: string }> = fastq.promise(opinionWorker, 1);

/** Asks the AI model about a file that waits for a person, and keeps what it says next to it. */
async function opinionWorker({ originTable, originId, tenant, found }: ModerationJob & { found: string }): Promise<void> {
  try {
    const [file] = await dbMultiSelect(["filename", "active", "checked"], originTable, "id = ?", [originId], true);
    // Decided or hidden while it was in the line.
    if (!file || file.active != 1 || file.checked != "0") return;
    const filePath = await getFilePath(file.filename);
    const said = filePath == "" ? null : await askAboutFile(filePath, found, tenant);
    if (!said) return;
    await logAuditEvent({
        eventtype: "opinion",
        origintable: originTable,
        originid: originId,
        actor: "ai model",
        source: "classifier",
        tenant,
        action: "opinion given",
        reason: said.answer,
        details: {description: said.answer, why: said.why, model: modelOf("files", tenant).name},
    });
  } catch (error) {
    logger.error(`opinionWorker - Could not ask about ${originTable}#${originId}: ${error}`);
  }
}

/** What the server found of a file that waits, for the AI model. */
const describeFound = (description: string, heldBy: string): string =>
    description == "SAFE" ? `The classifier of this server says SAFE, but it waits because ${heldBy == "tor guest" ? "somebody without an account sent it through Tor" : "whoever sent it had other files marked in the last day"}.`
    : description == emptyModerationCategory.description ? "The classifier of this server could not say anything of it."
    : `The classifier of this server says ${description}. It only knows how the picture looks, and it can be wrong.`;

/**
 * Worker function that processes the moderation task.
 * @param task - An object containing the task details.
 * @returns A Promise resolving to a moderationCategory result.
 */
async function moderationWorker(task: ModerationJob): Promise<ModerationCategory> {
  let result: ModerationCategory = emptyModerationCategory;

  try {
    const isMedia = task.originTable == "mediafiles";
    const taskData = await dbMultiSelect(isMedia ? ["id", "filename", "pubkey", "ip_address", "date", "held"] : ["id", "content"], task.originTable, "id = ?", [task.originId], true);

    if (!taskData || taskData.length === 0) {
        logger.info(`moderateFile - Record not found | ${task.originTable}#${task.originId}`);
        return result;
    }

    const engine = getConfig(task.tenant, ["media", "mediainspector", "type"]);
    if (engine !== "remote") {
        const filePath: string = await getFilePath(taskData[0].filename);
        result = await localEngineClassify(filePath, task.tenant);
    } else {
        result = await remoteEngineClassify(
            getFileUrl(taskData[0].filename, undefined, ""),
            getConfig(task.tenant, ["media", "mediainspector", "remote", "endpoint"]),
            getConfig(task.tenant, ["media", "mediainspector", "remote", "apikey"]),
            getConfig(task.tenant, ["media", "mediainspector", "remote", "secretkey"]),
        );
    }

    logger.info(`moderateFile - File moderation result: ${result.description} for file ${taskData[0].filename}`);

    // Update the final status in the database:
    // If result.code === '0', set status to '1' (approved); otherwise, set to '0' (rejected).
    let checkedValue = result.code === "0" ? "1" : "0";

    // A SAFE verdict doesn't publish two kinds of upload, they wait for a person:
    // guest uploads through Tor (held at upload) and uploaders with files flagged
    // in the last 24 h.
    const hold = !isMedia || checkedValue != "1" ? { by: "", from: 0 }
                 : taskData[0].held == "1" ? { by: "tor guest", from: 0 }
                 : await getSuspectHold(taskData[0].pubkey, taskData[0].ip_address);
    const heldBy = hold.by;
    if (heldBy != "") {
        checkedValue = "0";
        logger.info(`moderateFile - SAFE verdict held for review (${heldBy}) | ${task.originTable}#${task.originId}`);
    }

    // "2" is what it was given while it waited: anything else is what a person decided meanwhile.
    const updateChecked: boolean = await dbUpdate(task.originTable, { checked: checkedValue }, ["id", "checked"], [task.originId, "2"]);
    if (!updateChecked) {
        const still = await dbMultiSelect(["checked"], task.originTable, "id = ?", [task.originId], true);
        if (still.length > 0 && still[0].checked != "2") logger.info(`moderateFile - Decided by somebody while it was classified | ${task.originTable}#${task.originId}`);
        else if (still.length > 0) logger.error(`moderateFile - Failed to update record | ${task.originId}`);
        else logger.info(`moderateFile - Deleted while it was classified | ${task.originTable}#${task.originId}`);
    }

    // The verdict of a machine on somebody's file. Auditing it is what makes an
    // automatic rejection arguable later: which engine, what it answered, and
    // what it did to the record. "2" is the in-progress value moderateFile wrote
    // before enqueueing this task.
    if (updateChecked) {
        await logAuditEvent({
            eventtype: "classified",
            origintable: task.originTable,
            originid: task.originId,
            actor: "classifier",
            source: "classifier",
            tenant: task.tenant,
            previous_value: "2",
            new_value: checkedValue,
            action: checkedValue === "1" ? "record approved" : heldBy != "" ? `record left unchecked, ${heldBy == "tor guest" ? "Tor guest upload" : HELD_REASON}` : "record left unchecked",
            reason: result.description || "",
            details: {code: result.code, description: result.description, engine: engine === "remote" ? "remote" : "local", ...(heldBy != "" ? {heldBy} : {}), ...(hold.from != 0 ? {contagionFrom: hold.from} : {})},
        });
    }

    // The model of this server decides, the AI model only says what it thinks of the ones that wait.
    if (updateChecked && isMedia && checkedValue == "0" && engine === "llm" && isModelSet(modelOf("files", task.tenant))) {
        opinionQueue.push({ ...task, found: describeFound(result.description, heldBy) });
    }

    // A flagged file sends the uploader's other recent SAFE files back to pending.
    if (updateChecked && isMedia && isFlaggingVerdict(result.code)) {
        await spreadContagion(taskData[0], result.description || "Unknown", task.tenant);
    }

    return result;
  } catch (error) {
    // Never let the worker reject — fastq with concurrency=1 would stall the
    // entire moderation queue on the first thrown error in production.
    logger.error(`moderateFile - Worker exception on ${task.originTable}#${task.originId}: ${error}`);
    return result;
  }
}

/**
 * Enqueues a moderation task.
 * Immediately updates the record status to '2' (processing) and enqueues the job.
 *
 * @param url - URL of the file.
 * @param originTable - The database table where the record is stored.
 * @param originId - The ID of the record in the database.
 * @param originDomain - The domain of the file.
 * @returns A Promise resolving to a boolean indicating the moderation task was successfully enqueued.
 */
const moderateFile = async (originTable: string, originId: string, tenant: string): Promise<boolean> => {

    if (getConfig(tenant, ["media", "mediainspector", "enabled"]) === false) return false;

    // A hidden file has nothing to approve, and the remote engine would grade the
    // not-found banner as SAFE and write checked = 1 over a reported blob.
    if (originTable == "mediafiles") {
        const fileData = await dbMultiSelect(["active"], originTable, "id = ?", [originId], true);
        if (fileData.length > 0 && fileData[0].active != 1) {
            logger.info(`moderateFile - Skipped, record is not active | ${originTable}#${originId}`);
            return false;
        }
    }

    // Update the record status to "2" to indicate moderation is in progress
    const updateModerating: boolean = await dbUpdate(originTable, { checked: "2" }, ["id"], [originId]);
    if (!updateModerating) {
        logger.error(`moderateFile - Failed to update record | ${originId}`);
        return false;
    }

    try {
         moderationQueue.push({
            originTable,
            originId,
            tenant
        });
        logger.info(`moderateFile - ${getModerationQueueLength() + 1} items in moderation queue`);
        return true;
    } catch (error) {
        logger.error("moderateFile - Error processing task in moderation queue", error);
        return false;
    }
};

const getModerationQueueLength = (): number => {
    return moderationQueue.length();
}

/**
 * Returns records left at checked = 2 to pending.
 * The queue lives in memory, so a restart strands whatever was in it.
 *
 * @returns A Promise resolving to the number of records released.
 */
const cleanStuckModeration = async (): Promise<number> => {

    const stuck = await dbMultiSelect(["id"], "mediafiles", "checked = 2", [], false);
    if (stuck.length == 0) return 0;

    let released = 0;
    for (const record of stuck) {
        const update = await dbUpdate("mediafiles", { checked: "0" }, ["id"], [record.id]);
        if (!update) {
            logger.error(`cleanStuckModeration - Failed to release record | ${record.id}`);
            continue;
        }
        released++;
    }

    logger.info(`cleanStuckModeration - Released ${released} record(s) stuck in moderation`);
    return released;
}

export { moderateFile, getModerationQueueLength, cleanStuckModeration };