import fs from "fs";
import { logger } from "../logger.js";
import crypto from "crypto";
import { getConfig } from "../config/core.js";
import sharp from "sharp";
import ffmpeg from "fluent-ffmpeg";
import { createSlots } from "../utils.js";
import { registerGauge, registerPeakGauge } from "../diagnostics.js";

const createLocalFolder = async (path: string) : Promise<boolean> => {
    try {
        if (!fs.existsSync(path)) {
            fs.mkdirSync(path);
        }
    } catch {
        logger.error("Error creating folder", "|", path);
          return false;
    }
    return true;
}

const getLocalFolder = (path: string) : string => {
    if (!fs.existsSync(path)) {
        logger.error(`getLocalFolder - Folder does not exist: ${path}`);
        return "";
    }
    return path;
}

const copyLocalFile = async (originPath: string, destPath: string) : Promise<boolean> => {
    // Written aside and renamed when complete: a crash or a full disk halfway never
    // leaves a cut file under the final name, where later uploads take it as stored.
    const partial = `${destPath}.${crypto.randomBytes(6).toString("hex")}.part`;
    try {
        await fs.promises.copyFile(originPath, partial);
        const handle = await fs.promises.open(partial, "r+");
        try { await handle.sync(); } finally { await handle.close(); }
        await fs.promises.rename(partial, destPath);
    } catch (err){
        await fs.promises.rm(partial, { force: true }).catch(() => undefined);
        logger.error(`copyLocalFile - Error copying file to pubkey folder: ${originPath} -> ${destPath} with error: ${err}`);
        return false;
    }
    return true;
}

const deleteLocalFile = async (path:string) :Promise<boolean> => {
	
	try{
		fs.unlinkSync(path);
		return true;
	}catch(err){
        logger.error(`deleteLocalFile - Error deleting file: ${path} with error: ${err}`);
		return false;
	}

}

const getLocalFile = async (filePath: string) : Promise<boolean> => {
    try {
        return fs.existsSync(filePath);
    } catch {
        logger.error(`getLocalFile - Error checking file exist: ${filePath}`);
        return false;
    }
}

const writeLocalFile = async (filePath: string, file: Buffer) : Promise<boolean> => {
    try {
        if(!file || file.length == 0) {
            logger.error(`writeLocalFile - Empty file buffer: ${filePath}`);
            return false;
        }
        await fs.promises.writeFile(filePath, file);
    } catch {
        logger.error(`writeLocalFile - Error writing file: ${filePath}`);
        return false;
    }
    return true;
}


const TMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** What a restart left half done in the temporary folder: files of ours over a day old, and
 *  the frames of a video being looked at. */
const cleanTmpFolder = async (): Promise<void> => {
    const folder = getConfig(null, ["storage", "local", "tempPath"]);
    try {
        let cleaned = 0;
        for (const entry of await fs.promises.readdir(folder, { withFileTypes: true })) {
            const isOurs = entry.isFile() ? /^((in|out)[0-9a-f]{40}|probe-[0-9a-f-]{36})/.test(entry.name) : entry.isDirectory() && /^frames-[0-9a-f-]{36}$/.test(entry.name);
            if (!isOurs) continue;
            const file = folder + entry.name;
            const stat = await fs.promises.stat(file).catch(() => null);
            if (stat && Date.now() - stat.mtimeMs > TMP_MAX_AGE_MS) { await fs.promises.rm(file, { recursive: true, force: true }).catch(() => {}); cleaned++; }
        }
        if (cleaned > 0) logger.info(`cleanTmpFolder - Removed ${cleaned} old temporary files`);
    } catch (err) {
        logger.debug(`cleanTmpFolder - ${err}`);
    }
}

const saveTmpFile = async (filename : string, buffer: Express.Multer.File["buffer"]): Promise<string> => {

    if (filename == "" || buffer.length == 0) {
        return "";
    }

    const tmpPath = getConfig(null, ["storage", "local", "tempPath"]) + "in" + crypto.randomBytes(20).toString('hex') + filename;

    if (!await writeLocalFile(tmpPath, buffer)) {
        logger.error(`saveTmpFile - Error writing temp file to disk: ${tmpPath}`);
        return "";
    }
    return tmpPath;

}

// Thumbnail widths a client may ask for. A closed list, so nobody can fill
// the disk asking for every width between 1 and 4000.
const thumbnailWidths = [200, 400, 800];
// The ones that keep the shape of the file are asked for by height, for the rows of the gallery.
const thumbnailHeights = [320, 640];
// Strips and columns are cropped to this, as the gallery does (client/lib/gallery/rows.ts).
const THUMBNAIL_MAX_RATIO = 2;
const thumbnailPaths = (filePath: string): string[] => [...thumbnailWidths.map(width => `${filePath}.t${width}.webp`), ...thumbnailHeights.map(height => `${filePath}.h${height}.webp`)];
const thumbnailJobs = new Map<string, Promise<string>>();
// Every job decodes the whole original: two at a time, a short wait, and the caller
// serves the original when the queue is full.
const thumbnailSlots = createSlots(2);
// A page of the gallery asks for 60 at once.
const THUMBNAIL_MAX_WAITING = 80;
const THUMBNAIL_WAIT_MS = 5000;
// Thumbnails are for photos and memes, not 200 MP scans (~700 MB decoded each)
const THUMBNAIL_MAX_PIXELS = 50_000_000;
// Originals that failed to decode, so they aren't decoded again on every home page view
const thumbnailFailures = new Map<string, number>();
const THUMBNAIL_FAILURE_TTL_MS = 6 * 60 * 60 * 1000;
const THUMBNAIL_FAILURE_MAX = 10000;

// One video at a time: a frame costs far more than shrinking a picture.
const posterSlots = createSlots(1);
const POSTER_TIMEOUT_MS = 15000;

// A frame that says something about the video (the first one is often black), as a picture.
const saveVideoFrame = (videoPath: string, framePath: string): Promise<void> => new Promise((resolve, reject) => {
    const command = ffmpeg(videoPath)
        .inputOptions(["-protocol_whitelist", "file", "-threads", "1"])
        .outputOptions(["-an", "-frames:v", "1", "-vf", "thumbnail=30,scale='min(1600,iw)':-2", "-f", "image2", "-c:v", "mjpeg"])
        .on("end", () => { clearTimeout(timer); resolve(); })
        .on("error", (err: Error) => { clearTimeout(timer); reject(err); });
    const timer = setTimeout(() => command.kill("SIGKILL"), POSTER_TIMEOUT_MS);
    command.save(framePath);
});

const fileExists = async (filePath: string): Promise<boolean> =>
    fs.promises.access(filePath).then(() => true, () => false);

/**
 * Get the path of a webp thumbnail for an image or a video, generating it next to the
 * original the first time. Square and centred by width, or in the shape of the file
 * by height. Animated files keep only their first frame.
 * @param filePath The path of the original file
 * @param size One of thumbnailWidths, or of thumbnailHeights with keepShape
 * @param isVideo A video: the thumbnail is one of its frames
 * @param keepShape As wide as the file is for that height, instead of square
 * @returns The thumbnail path, or "" if there is none (undecodable, too big or busy)
 */
const getLocalThumbnail = async (filePath: string, size: number, isVideo: boolean = false, keepShape: boolean = false) : Promise<string> => {

    const slots = isVideo ? posterSlots : thumbnailSlots;

    const thumbPath = `${filePath}.${keepShape ? "h" : "t"}${size}.webp`;
    if (await fileExists(thumbPath)) return thumbPath;

    const failedAt = thumbnailFailures.get(filePath);
    if (failedAt !== undefined) {
        if (Date.now() - failedAt < THUMBNAIL_FAILURE_TTL_MS) return "";
        thumbnailFailures.delete(filePath);
    }

    // Same thumbnail asked twice at once: the second one waits for the first
    const running = thumbnailJobs.get(thumbPath);
    if (running) return running;

    if (slots.waiting() >= THUMBNAIL_MAX_WAITING) return "";

    const job = (async () => {
        if (!await slots.acquire(isVideo ? POSTER_TIMEOUT_MS * 2 : THUMBNAIL_WAIT_MS)) return "";
        const tmpPath = `${thumbPath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
        const framePath = `${tmpPath}.jpg`;
        try {
            if (isVideo) await saveVideoFrame(filePath, framePath);
            const maxPixels = Math.min(Number(getConfig(null, ["media", "maxInputPixels"])) || THUMBNAIL_MAX_PIXELS, THUMBNAIL_MAX_PIXELS);
            const image = sharp(isVideo ? framePath : filePath, { pages: 1, limitInputPixels: maxPixels });
            const { width = size, height = size, orientation = 1 } = await image.metadata();
            // From 5 on the picture is lying down, and rotate() stands it up.
            const [w, h] = orientation >= 5 ? [height, width] : [width, height];
            // Never upscale: a 100px image or a 4000x300 panorama crops at its short side
            const side = Math.min(size, keepShape ? h : Math.min(w, h));
            const across = keepShape ? Math.max(1, Math.round(side * Math.min(THUMBNAIL_MAX_RATIO, Math.max(1 / THUMBNAIL_MAX_RATIO, w / h)))) : side;
            await image
                .rotate()
                .resize({ width: across, height: side, fit: "cover" })
                .webp({ quality: 75 })
                .toFile(tmpPath);
            await fs.promises.rename(tmpPath, thumbPath);
            // The original may have been deleted (or banned) while this ran
            if (!await fileExists(filePath)) {
                await fs.promises.unlink(thumbPath).catch(() => {});
                return "";
            }
            return thumbPath;
        } catch (err) {
            logger.info(`getLocalThumbnail - Unable to generate thumbnail for ${filePath}: ${err}`);
            await fs.promises.unlink(tmpPath).catch(() => {});
            if (thumbnailFailures.size >= THUMBNAIL_FAILURE_MAX) thumbnailFailures.clear();
            thumbnailFailures.set(filePath, Date.now());
            return "";
        } finally {
            if (isVideo) await fs.promises.unlink(framePath).catch(() => {});
            slots.release();
        }
    })().finally(() => thumbnailJobs.delete(thumbPath));

    thumbnailJobs.set(thumbPath, job);
    return job;
}

/**
 * Delete every thumbnail of a file. A missing thumbnail is not an error.
 * Waits for any thumbnail of it still being generated, so none is left behind.
 * @param filePath The path of the original file
 */
const deleteLocalThumbnails = async (filePath: string) : Promise<void> => {
    const thumbs = thumbnailPaths(filePath);
    await Promise.all(thumbs.map(thumb => thumbnailJobs.get(thumb)?.catch(() => "")));
    thumbnailFailures.delete(filePath);
    for (const thumb of thumbs) {
        try {
            await fs.promises.unlink(thumb);
        } catch (err: any) {
            if (err.code != "ENOENT") logger.error(`deleteLocalThumbnails - Error deleting thumbnail: ${thumb} with error: ${err}`);
        }
    }
}

// Sizes logged by lib/diagnostics.ts, to see what grows.
registerGauge("thumbs.jobs", () => thumbnailJobs.size);
registerGauge("thumbs.failures", () => thumbnailFailures.size);
// sharp jobs share the libuv pool with every file read: waiting for a thread, and running.
registerPeakGauge("sharp.queue", () => sharp.counters().queue);
registerPeakGauge("sharp.active", () => sharp.counters().process);

export { 
    createLocalFolder, 
    getLocalFolder,
    copyLocalFile, 
    deleteLocalFile, 
    getLocalFile, 
    writeLocalFile,
    saveTmpFile,
    cleanTmpFolder,
    thumbnailWidths,
    thumbnailHeights,
    getLocalThumbnail,
    deleteLocalThumbnails
};