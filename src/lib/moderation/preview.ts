import fs from "fs";
import os from "os";
import path from "path";
import ffmpeg from "fluent-ffmpeg";
import { logger } from "../logger.js";

// iPhone and HLS-style uploads arrive as fragmented MP4 (moov + mvex, then
// moof/mdat pairs). VLC plays them, Chrome often paints them black. The stored
// bytes can't change (the URL is their sha256), so moderation gets a remuxed
// copy instead: same streams, no re-encode, regular moov up front.

const previewDir = path.join(os.tmpdir(), "nostrcheck-preview");
const previewMaxAge = 24 * 60 * 60 * 1000;
const remuxTimeout = 60 * 1000;
const inFlight = new Map<string, Promise<string>>();

/**
 * Whether the file is a fragmented MP4. Only the head is read: the mvex box
 * sits in the moov, and moof follows it straight away.
 */
const isFragmentedMp4 = async (filePath: string): Promise<boolean> => {

	let handle: fs.promises.FileHandle | undefined;
	try {
		handle = await fs.promises.open(filePath, "r");
		const buffer = Buffer.alloc(64 * 1024);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		const head = buffer.subarray(0, bytesRead);
		return head.includes("mvex") || head.includes("moof");
	} catch (error) {
		logger.error(`isFragmentedMp4 - Unable to read ${filePath}: ${error}`);
		return false;
	} finally {
		await handle?.close();
	}
};

// Old copies go on every new remux; a day covers a review session.
const prunePreviews = async (): Promise<void> => {
	try {
		const now = Date.now();
		for (const name of await fs.promises.readdir(previewDir)) {
			const file = path.join(previewDir, name);
			const stat = await fs.promises.stat(file).catch(() => null);
			if (stat && now - stat.mtimeMs > previewMaxAge) await fs.promises.rm(file, { force: true });
		}
	} catch (error) {
		logger.warn(`prunePreviews - Unable to prune ${previewDir}: ${error}`);
	}
};

const remux = (input: string, output: string): Promise<void> => new Promise((resolve, reject) => {
	const partial = `${output}.part`;
	const command = ffmpeg(input)
		.outputOptions(["-map", "0", "-c", "copy", "-movflags", "+faststart"])
		.format("mp4")
		.on("end", () => {
			clearTimeout(timer);
			fs.promises.rename(partial, output).then(resolve, reject);
		})
		.on("error", (err) => {
			clearTimeout(timer);
			fs.promises.rm(partial, { force: true }).finally(() => reject(err));
		});
	const timer = setTimeout(() => command.kill("SIGKILL"), remuxTimeout);
	command.save(partial);
});

const previewPath = (filename: string): string => path.join(previewDir, `${path.basename(filename).replace(/[^A-Za-z0-9._-]/g, "_")}.mp4`);

/**
 * Path of a browser-playable copy of a fragmented MP4, remuxed once and kept
 * for a day. Concurrent requests for the same file share one ffmpeg run.
 *
 * @param filePath - Absolute path of the stored file.
 * @param filename - Stored filename, used as the cache key.
 * @returns The preview path, or "" when the remux failed.
 */
const getRemuxedPreview = async (filePath: string, filename: string): Promise<string> => {

	const output = previewPath(filename);
	if (fs.existsSync(output)) return output;

	const running = inFlight.get(output);
	if (running) return running;

	const job = (async () => {
		try {
			await fs.promises.mkdir(previewDir, { recursive: true });
			await remux(filePath, output);
			prunePreviews();
			logger.info(`getRemuxedPreview - Remuxed fragmented MP4 for review: ${filename}`);
			return output;
		} catch (error) {
			logger.error(`getRemuxedPreview - Unable to remux ${filename}: ${error}`);
			return "";
		} finally {
			inFlight.delete(output);
		}
	})();
	inFlight.set(output, job);
	return job;
};

/** The copy goes with the file. */
const dropPreview = (filename: string): Promise<void> => fs.promises.rm(previewPath(filename), { force: true }).catch(error => { logger.warn(`dropPreview - ${filename}: ${error}`); });

export { isFragmentedMp4, getRemuxedPreview, dropPreview };
