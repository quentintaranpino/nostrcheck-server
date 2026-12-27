import { PythonShell } from 'python-shell';
import axios from 'axios';
import FormData from 'form-data';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { logger } from '../logger.js';
import { emptyModerationCategory, moderationCategories, ModerationCategory } from '../../interfaces/moderation.js';
import { extractVideoFrames } from '../media.js';
import { getConfig } from '../config/core.js';

let localModel: PythonShell | null = null;

// Stopping: a file still in the queue started a new one after everything had been told to
// stop, and the restart waited a minute and a half for it.
let closing = false;
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => { closing = true; });
process.once("exit", () => { try { localModel?.childProcess?.kill("SIGKILL"); } catch { /* already gone */ } });

const START_TIMEOUT = 30000;
const KILL_GRACE = 5000;
const IDLE_STOP = 30000;

// Files being classified, and the timer that stops the server when there are none.
let working = 0;
let idleTimer: NodeJS.Timeout | null = null;

// Outcome of every classify request in the last 24 h, for the dashboard overview.
const DAY_MS = 24 * 60 * 60 * 1000;
const classifyLog: { at: number; ok: boolean }[] = [];
const noteClassify = (ok: boolean): void => {
    const now = Date.now();
    classifyLog.push({ at: now, ok });
    while (classifyLog.length > 0 && classifyLog[0].at < now - DAY_MS) classifyLog.shift();
};

/**
 * Whether the local model server is up and how its classify requests went in
 * the last 24 h (since the start, when the process is younger).
 */
const getLocalEngineHealth = (): { running: boolean; ok: number; failed: number } => {
    const since = Date.now() - DAY_MS;
    const recent = classifyLog.filter(entry => entry.at >= since);
    return { running: localModel != null, ok: recent.filter(entry => entry.ok).length, failed: recent.filter(entry => !entry.ok).length };
};

/**
 * Start the local AI moderation server using a Python virtual environment
 * @returns {Promise<boolean>}
 */ 
const localEngineStart = async (): Promise<boolean> => {
    return new Promise( (resolve, reject) => {

        const localModelPath = './scripts/moderation/localEngine.py';
        const venvPythonPath = process.platform === "win32" ? ".\\.venv\\Scripts\\python.exe" : "./.venv/bin/python";

        if (localModel) {
            logger.debug(`localEngineStart - Local AI moderation server is already running.`);
            resolve(true);
            return;
        }

        if (!fs.existsSync(localModelPath)) {
            logger.error(`localEngineStart - Local AI moderation server script not found: ${localModelPath}`);
            reject(false);
            return;
        }
        if (closing) { reject(false); return; }
        if (!fs.existsSync(venvPythonPath)) {
            logger.error(`localEngineStart - Python virtual environment not found: ${venvPythonPath}`);
            reject(false);
            return;
        }

        logger.debug(`localEngineStart - Starting local AI moderation server using Python virtual environment: ${venvPythonPath}`);

        // This start's own shell. The handlers below only clear localModel while it
        // is still this one: a failed start closing late used to null the next,
        // healthy start, which then ran on as an orphan holding port 3001 while every
        // later start failed on the port (a spawn per classification).
        let shell: PythonShell;
        try{
            shell = new PythonShell(localModelPath, {
                pythonPath: venvPythonPath,  
                pythonOptions: ['-u'],
            });
            localModel = shell;
        } catch (error) {
            logger.error(`localEngineStart - Failed to start local AI moderation server: ${error}`);
            reject(false);
            return;
        }


        // Settle once: without this the queue (concurrency 1) waits forever when the
        // port is already taken by an orphaned python, which never writes to stdout.
        let settled = false;
        const settle = (value: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(startTimer);
            resolve(value);
        };

        const startTimer = setTimeout(() => {
            logger.error(`localEngineStart - Local AI moderation server did not start in ${START_TIMEOUT}ms.`);
            if (localModel === shell) localEngineStop();
            else { try { shell.terminate(); } catch { /* already gone */ } }
            settle(false);
        }, START_TIMEOUT);

        shell.on('message', (message) => {
            logger.debug(`localEngineStart - ${message}`);
            logger.debug(`localEngineStart - Local AI moderation server started successfully.`);
            settle(true);
            return;
        });

        // Python writes the bind error here, not to stdout.
        shell.on('stderr', (stderr) => {
            logger.debug(`localEngineStart - ${stderr}`);
            if (stderr.toString().includes("Address already in use") || stderr.toString().includes("EADDRINUSE")) {
                logger.error(`localEngineStart - Port 3001 already in use, another instance is still running.`);
                if (localModel === shell) localEngineStop();
                else { try { shell.terminate(); } catch { /* already gone */ } }
                settle(false);
            }
        });

        shell.on('error', (err) => {
            logger.error(`localEngineStart - Local AI moderation server failed to start with error: ${err}`);
            if (localModel === shell) localModel = null;
            settle(false);
            return;
        });

        shell.on('close', () => {
            logger.debug('localEngineStart - Local AI moderation server stopped.');
            if (localModel === shell) localModel = null;
			settle(false);
            return;
        });
    });
};

/* 
* Stop the local AI moderation server
* @returns {void}
*/
const localEngineStop = () => {
    if (!localModel) {
        logger.debug(`localEngineStop - AI server already stopped.`);
        return;
    }
    const pid = localModel.childProcess?.pid;

    try {
        localModel.terminate();
    } catch (e) {
        logger.error(`localEngineStop - Error terminating server: ${e}`);
    } finally {
        localModel = null;
        logger.debug(`localEngineStop - Local AI moderation server stopped.`);
    }

    // terminate() sends SIGTERM and flask with a loaded model does not always die,
    // leaving an orphan holding port 3001 and its model in memory.
    if (pid) {
        setTimeout(() => {
            try {
                process.kill(pid, 0);
                process.kill(pid, 'SIGKILL');
                logger.warn(`localEngineStop - Server did not exit, killed pid ${pid}`);
            } catch {
                // already gone
            }
        }, KILL_GRACE);
    }
};

/**
 * Send a request to the local AI moderation server
 * @param {string} modelName - The name of the model
 * @param {string} endpoint - The endpoint to send the request to
 * @param {string} filePath - The path to the file to be moderated
 * @returns {Promise<string>} The response from the server
 */
const sendRequest = async (modelName: string, endpoint: string,  filePath: string = "", strictness: number = 0): Promise<string> => {

    try{
        
        if (!localModel) {
            const initLocalModel = await localEngineStart();
            if (!initLocalModel) {
                logger.error(`sendRequest - The AI moderation server did not start, files stay pending for review`);
                if (endpoint === "classify") noteClassify(false);
                return "99:Unknown";
            }
        }

        const form = new FormData();

        filePath != "" ? form.append('file', fs.createReadStream(filePath)) : null;

        logger.debug(`sendRequest - Sending request to local AI moderation server: ${endpoint}`);

		if (endpoint === "classify"){
			const response = await axios.post(`http://localhost:3001/${endpoint}?model_name=${modelName}&strictness=${strictness}`, 
                form,
                {
                    headers: {...form.getHeaders()},
                    timeout: 60000 
                }
            );
			noteClassify(!!response.data);
			return response.data ? response.data.label.toString() : "99:Unknown";
		}
        if (endpoint === "classes") {
            const response = await axios.get(
                `http://localhost:3001/${endpoint}?model_name=${modelName}`,
                {
                    timeout: 60000,
                }
            );
            return response.data ? JSON.stringify(response.data) : "No classes found";
        }

		return "99:Unknown";

    } catch (error) {
        const reason = error instanceof AggregateError ? error.errors.join(", ")
            : axios.isAxiosError(error) && error.response ? `${error.response.status} ${error.response.data?.error || ""}`.trim()
            : String(error);
        logger.warn(`sendRequest - AI moderation failed on ${path.basename(filePath) || endpoint}: ${reason}`);

        // Only stop the model when the server itself is unreachable. A 4xx/5xx on one
        // file used to kill it for every file behind it, and the next one paid a cold
        // start plus model load inside the same 60s budget.
        if (endpoint === "classify") noteClassify(false);

        const engineDown = error instanceof AggregateError || (axios.isAxiosError(error) && !error.response);
        if (engineDown) localEngineStop();

        return endpoint === "classify" ? "99:Unknown" : "No classes found";
    }
}

const parseResult = (result: string): ModerationCategory => {
    const splitResult = result.split(" ");
    for (let i = 0; i < splitResult.length; i++) {
        const word = splitResult[i];
        for (let j = 0; j < moderationCategories.length; j++) {
            const category = moderationCategories[j];
            if (category.description.toLowerCase().includes(word.toString().toLowerCase())) {
                return category;
            }
        }
    }
    return emptyModerationCategory;
}

/**
 * The verdict of a video from the ones of its frames. A frame that could not be
 * looked at says nothing about the video, but without it nobody can say it is safe.
 * @param codes - Category code of each frame.
 */
const videoVerdict = (codes: string[]): ModerationCategory => {
    if (codes.some(code => code != '0' && code != emptyModerationCategory.code)) return { code: '2', description: 'UNSAFE' };
    if (codes.length == 0 || codes.includes(emptyModerationCategory.code)) return emptyModerationCategory;
    return { code: '0', description: 'SAFE' };
};

/**
 * Classify a file using the local AI moderation server
 * @param {string} filePath - The path to the file to be moderated
 * @returns {Promise<moderationCategory>} The category of the file
 */
const localEngineClassify = async (filePath: string, tenant: string): Promise<ModerationCategory> => {
    working++;
    if (idleTimer) clearTimeout(idleTimer);
    try {
        return await classifyFile(filePath, tenant);
    } finally {
        working--;
        if (working == 0) {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => { if (working == 0) localEngineStop(); }, IDLE_STOP);
        }
    }
};

const classifyFile = async (filePath: string, tenant: string): Promise<ModerationCategory> => {

	if (!filePath || filePath === "") {
		logger.error(`localEngineClassify - File path is empty`);
		return emptyModerationCategory;
	}

    const modelName = getConfig(tenant, ["media", "mediainspector", "local", "modelName"]);
    // How close (0-1) a stricter label has to come to the winner to take over. 0 is plain argmax.
    const strictness = Math.min(0.5, Math.max(0, Number(getConfig(tenant, ["media", "mediainspector", "local", "strictness"])) || 0));
    let moderationResult : string = "";

    const fileExtension = filePath.split('.').pop();

    // Video files need to be split into frames and each frame needs to be moderated
    if (fileExtension == 'mp4' || fileExtension == 'webm' || fileExtension == 'mov') {
        const framesPath = path.join(getConfig(tenant, ["storage", "local", "tempPath"]), `frames-${crypto.randomUUID()}`);
        const frames = await extractVideoFrames(filePath, framesPath);
        const codes: string[] = [];
        for (const f of frames) {
            codes.push(parseResult(await sendRequest(modelName, "classify", f, strictness)).code);
            // Not one frame after another against a server that is down.
            if (codes.slice(-3).filter(code => code == emptyModerationCategory.code).length == 3) break;
        }
        await fs.promises.rm(framesPath, { recursive: true, force: true }).catch(error => logger.error(`localEngineClassify - Failed to delete video frames: ${framesPath} ${error}`));
        return videoVerdict(codes);
    }
    
    // Image files can be moderated directly
    moderationResult = await sendRequest(modelName, "classify", filePath, strictness);

    logger.info(`localEngineClassify - File moderation result: ${moderationResult}`);

    return parseResult(moderationResult);
}




export { localEngineClassify, getLocalEngineHealth, videoVerdict }
