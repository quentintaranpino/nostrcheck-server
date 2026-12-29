// https://github.com/hzrd149/blossom/blob/master/buds/05.md

import crypto from "crypto";
import { Request } from "express";
import { initRedis } from "../redis/client.js";
import { logger } from "../logger.js";

const redisCore = await initRedis(0, false);

/**
 * Deferred answers for PUT /media (BUD-05). The spec answers when the file is
 * converted, and a long video outlives the patience of any proxy in between. A
 * client that asks for it with `Prefer: respond-async` (RFC 7240) gets a 202 at
 * once, with the address to ask at in `Location`; the rest are answered as ever.
 *
 * The address carries a random id, so it can be read without signing again and
 * nobody finds somebody else's.
 */

// Longer than any conversion waits in the queue. The file is stored either way.
const JOB_SECONDS = 3 * 60 * 60;

interface UploadJob {
	fileid: string;
	// The answer the request would have had, once there is one.
	answer: { code: number, body: object } | null;
}

/**
 * Whether the client takes a deferred answer.
 * @param header - The Prefer header, with one or more preferences.
 */
const prefersAsync = (header: string | string[] | undefined): boolean => {
	const value = Array.isArray(header) ? header.join(",") : header || "";
	return value.split(",").some(item => item.split(";")[0].trim().toLowerCase() == "respond-async");
};

const isJobId = (id: string): boolean => /^[a-f0-9]{32}$/.test(id);

const saveJob = (id: string, job: UploadJob) => redisCore.set(`upload:job:${id}`, JSON.stringify(job), { EX: JOB_SECONDS });

/** Opens a job for a file that is about to be converted. */
const openUploadJob = async (fileid: string): Promise<string> => {
	const id = crypto.randomBytes(16).toString("hex");
	await saveJob(id, { fileid: String(fileid), answer: null });
	return id;
};

/** Leaves the answer of a job for whoever asks for it. */
const closeUploadJob = async (id: string, fileid: string, code: number, body: object): Promise<void> => {
	await saveJob(id, { fileid: String(fileid), answer: { code, body } });
};

const readUploadJob = async (id: string): Promise<UploadJob | null> => {
	if (!isJobId(id)) return null;
	const stored = await redisCore.get(`upload:job:${id}`);
	if (!stored) return null;
	try {
		return JSON.parse(stored) as UploadJob;
	} catch (err) {
		logger.error(`readUploadJob - Unreadable job ${id}: ${err}`);
		return null;
	}
};

const wantsDeferred = (req: Request): boolean => prefersAsync(req.headers["prefer"]);

export { prefersAsync, wantsDeferred, openUploadJob, closeUploadJob, readUploadJob };
