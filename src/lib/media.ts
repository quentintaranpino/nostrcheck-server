import fastq, { queueAsPromised } from "fastq";
import ffmpeg from "fluent-ffmpeg";
import fs from "fs";

import { MediaJob, LegacyMediaReturnMessage, FileData, UploadTypes } from "../interfaces/media.js";
import { logger } from "./logger.js";
import { connect, dbMultiSelect, dbUpdate } from "./database/core.js";
import {FileTypeParser, FileTypeResult} from 'file-type/core';
import { Request } from "express";
import { generatefileHashfromfile } from "./hash.js";
import crypto from "crypto";
import { getClientInfo } from "./security/ips.js";
import path from "path";
import sharp from "sharp";
import { getLocalFilePath, getStoredPath, saveFile } from "./storage/core.js";
import { acquireLock } from "./storage/locks.js";
import { deleteLocalFile } from "./storage/local.js";
import { moderateFile } from "./moderation/core.js";
import { getHostInfo } from "./utils.js";
import { getConfig } from "./config/core.js";

const prepareFile = async (t: MediaJob): Promise<void> =>{

	logger.info(`prepareFile - Processing file, queue size = ${getMediaQueue(t.filedata).length() +1}`);

	// Every failure rejects the job, so a caller awaiting the queue (Blossom) can answer with an
	// error, and marks the row, so one polling its status (NIP-96) is told.
	try {
		const file = Array.isArray(t.req.files) ? t.req.files[0] : undefined;
		if (!file) throw new Error("File is empty");
		if (!t.filedata.media_type) throw new Error("File type is empty");
		if (!t.filedata.pubkey) throw new Error("File pubkey is empty");

		logger.info(`prepareFile - Processing file ${file.originalname} | ${getClientInfo(t.req).ip}`);
		if (await processFile(file, t.filedata, 0) == false) throw new Error("Media could not be processed");
	} catch (error) {
		logger.error(`prepareFile - ${error} | ${t.filedata.filename} | ${getClientInfo(t.req).ip}`);
		await failUpload(t.filedata);
		throw error;
	}

}

/**
 * Leaves an upload that could not be processed as failed: its row stops being listed and
 * counted, and the temp files go. Never throws.
 */
const failUpload = async (filedata: FileData): Promise<void> => {

	for (const tmp of [filedata.conversionInputPath, filedata.conversionOutputPath]) {
		if (tmp != "" && fs.existsSync(tmp)) await deleteLocalFile(tmp);
	}

	const [row] = await dbMultiSelect(["active", "hash", "filesize", "localPath"], "mediafiles", "id = ?", [filedata.fileid], true);
	if (!row) return;

	// The same file sent twice at once: the other upload stored it, so the row is good.
	const storedPath = row.hash ? getLocalFilePath(row.localPath, filedata.filename) : "";
	if (storedPath != "" && fs.existsSync(storedPath) && fs.statSync(storedPath).size == Number(row.filesize)) {
		await dbUpdate("mediafiles", { status: "success" }, ["id"], [filedata.fileid]);
		return;
	}

	// Hidden by moderation while it was processed: "error" would let the same bytes in again.
	await dbUpdate("mediafiles", row.active == "1" ? { status: "error", active: "0" } : { status: "hidden" }, ["id"], [filedata.fileid]);
};

// One lane per kind of work, so an image doesn't wait for somebody else's video.
// Untouched files only get stored; a video takes the machine for itself.
const storeQueue: queueAsPromised<MediaJob> = fastq.promise(prepareFile, 4);
const imageQueue: queueAsPromised<MediaJob> = fastq.promise(prepareFile, 2);
const videoQueue: queueAsPromised<MediaJob> = fastq.promise(prepareFile, 1);

/**
 * Waits for the uploads already accepted, before the server stops. Not for videos: they take minutes.
 * @param ms - The longest it waits.
 * @returns How many were left.
 */
const drainMedia = async (ms: number): Promise<number> => {
	const left = (): number => [storeQueue, imageQueue].reduce((sum, queue) => sum + queue.length() + queue.running(), 0);
	const until = Date.now() + ms;
	while (left() > 0 && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100));
	return left();
};

const getMediaQueue = (filedata: FileData): queueAsPromised<MediaJob> => {
	if (filedata.no_transform == true) return storeQueue;
	return filedata.originalmime.startsWith("image") ? imageQueue : videoQueue;
};

// A video nobody can convert in this time holds up everybody else's. Waiting ones keep
// their file in the temporary folder, so there is an end to how many.
const CONVERSION_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_VIDEOS_WAITING = 40;
// Of those, how many from the same key (or address, for guests).
const MAX_VIDEOS_WAITING_EACH = 5;

/** Whether there is no room for another file of this kind. The client is told to come back. */
const isMediaQueueFull = (filedata: FileData, ip: string): boolean => {
	const queue = getMediaQueue(filedata);
	if (queue != videoQueue) return false;
	if (queue.length() >= MAX_VIDEOS_WAITING) return true;
	const isGuest = filedata.pubkey == getConfig(null, ["server", "pubkey"]);
	const theirs = queue.getQueue().filter(job => job.filedata.pubkey == filedata.pubkey && (!isGuest || getClientInfo(job.req).ip == ip));
	return theirs.length >= MAX_VIDEOS_WAITING_EACH;
};

const processFile = async ( inputFile: Express.Multer.File,	options: FileData, retry:number = 0): Promise<boolean> =>{

	if (retry > 5) {return false}

	// path.basename strips any directory components in case a hostile filename
	// ever bypasses upstream sanitisation.
	const safeFilename = path.basename(options.filename);
	options.conversionOutputPath = path.join(
		getConfig(options.tenant, ["storage", "local", "tempPath"]),
		"out" + crypto.randomBytes(20).toString('hex') + safeFilename
	);

	logger.debug(`processFile - Processing file: ${inputFile.originalname}, using temporary paths: ${options.conversionInputPath}, ${options.conversionOutputPath}`);

	// The executor is async: without this catch an error thrown in it never settles the
	// promise, and the queue lane waits for it for ever.
	const result = new Promise((resolve, reject) => { (async () => {

		const processing = await dbUpdate('mediafiles',{'status':'processing'}, ['id'], [options.fileid]);
		if (!processing) {
			// Deleted while it waited in the queue: nothing to convert.
			logger.warn(`processFile - No row to process, upload dropped | id: ${options.fileid}`);
			reject("The upload was deleted");
			return;
		}

		if (options.no_transform == true) {
			logger.debug(`processFile - no_transform flag detected, skipping file conversion`);
			if (await finalizeFileProcessing(options)) {
				logger.info(`processFile - File processed successfully: ${options.filename} ${options.filesize} bytes`);
				resolve(true);
				return;
			}
			else{
				reject("Error finalizing file processing");
				return;
			}
		}

		let MediaDuration: number = 0;
		let ConversionDuration : number = 0;
		options.newFileDimensions = (await setMediaDimensions(options.conversionInputPath, options)).toString()


		if (options.originalmime.startsWith("image")) {

			if (await initImageConversionEngine(options) == false) {
				reject("Error converting image");
				return;
			}
			if (await finalizeFileProcessing(options)) {
				logger.info(`processFile - File processed successfully: ${options.filename} ${options.filesize} bytes`);
				resolve(true);
				return;
			}
			else{
				reject("Error finalizing file processing");
				return;
			}
			
		}else{

			const videConversion = initVideoConversionEngine(options);
			let tooLong = false;
			const timer = setTimeout(() => { tooLong = true; videConversion.kill("SIGKILL"); }, CONVERSION_TIMEOUT_MS);

			videConversion
			.on("end", async(end) => {
				clearTimeout(timer);

				if (await finalizeFileProcessing(options)) {
					logger.info(`processFile - File processed successfully: ${options.filename} ${ConversionDuration /2} seconds`);	
					resolve(end);
				}
				else{
					reject("Error finalizing file processing");
				}
			})
			.on("error", async (err) => {
				clearTimeout(timer);
				if (tooLong) {
					// Once more would take as long.
					logger.warn(`processFile - Conversion stopped after ${CONVERSION_TIMEOUT_MS / 60000} minutes: ${options.filename}`);
					if (fs.existsSync(options.conversionOutputPath)) await deleteLocalFile(options.conversionOutputPath);
					reject(err);
					return;
				}
				logger.warn(`processFile - Error converting file: ${options.filename}, retry: ${retry}/5, with error ${err}`);
				retry++
				if (fs.existsSync(options.conversionOutputPath)) await deleteLocalFile(options.conversionOutputPath);

				if (retry > 5){
					logger.error(`processFile - Error converting file after 5 retries: ${inputFile.originalname}`);
					reject(err);
					return;
				}

				// The input stays on disk for the retry, which decides the outcome of this attempt.
				await new Promise((resolve) => setTimeout(resolve, 3000));
				if (await processFile(inputFile, options, retry)) {
					resolve(true);
				} else {
					reject(err);
				}

			})
			.on("codecData", (data) => {
				MediaDuration = parseInt(data.duration.replace(/:/g, ""));
			})
			.on("progress", async (data) => {

				const time = parseInt(data.timemark.replace(/:/g, ""));
				let percent: number = (time / MediaDuration) * 100;
				ConversionDuration = ConversionDuration + 1;
				if (percent < 0) {
					percent = 0;
				}
		
				if (percent %4 > 0 && percent %4 < 1){
					logger.debug(`Processing : ` +	`${options.filename} - ${Number(percent).toFixed(0)} %`	);
					await dbUpdate('mediafiles',{'percentage' : Number(percent).toFixed(0).toString()}, ['id'], [options.fileid]);
				}
				
			})
			.run();
		}
	
	})().catch((error) => {
		logger.error(`processFile - Error processing file: ${options.filename}: ${error}`);
		reject(error);
	}); });

	return result.then(() => true).catch(() => false);
	
}

// Fits a video inside width x height without ever stretching or upscaling it.
// ffmpeg applies the rotation before the filters, so iw/ih are already the
// displayed size and no previous ffprobe is needed.
const getVideoFitFilters = (width: number, height: number) => {

	const ratio = `min(1,min(${width}/(iw*sar),${height}/ih))`;

	return [
		{ filter: "scale", options: { w: `max(2,trunc(iw*sar*${ratio}/2)*2)`, h: `max(2,trunc(ih*${ratio}/2)*2)` } },
		{ filter: "setsar", options: "1" },
	];

}

const initVideoConversionEngine = (file: FileData) => {

	const ffmpegEngine = ffmpeg(file.conversionInputPath)
		.outputOption(["-loop 0"]); //Always loop. If is an image it will not apply.

	// Avatars and banners keep their fixed size, the rest of the videos keep their aspect ratio.
	const boxWidth = Number(getConfig(file.tenant, ["media", "transform", "media", "video", "width"]));
	const boxHeight = Number(getConfig(file.tenant, ["media", "transform", "media", "video", "height"]));
	const fitVideo = file.originalmime.startsWith("video") && file.media_type != "avatar" && file.media_type != "banner" && boxWidth > 0 && boxHeight > 0;

	if (fitVideo) {
		ffmpegEngine.videoFilters(getVideoFitFilters(boxWidth, boxHeight));
	} else {
		ffmpegEngine.setSize(file.newFileDimensions);
	}

	ffmpegEngine
		.output(file.conversionOutputPath)
		.toFormat(file.filename.split(".").pop() || "");

    if (file.filename.split(".").pop() == "webp" && file.originalmime != "image/gif") {
        ffmpegEngine.frames(1); //Fix IOS issue when uploading some portrait images.
    }

    if (file.outputoptions != "") {
        ffmpegEngine.outputOptions(file.outputoptions)
    }

	// ffmpeg copies the metadata by default, and phones write the GPS position there.
	ffmpegEngine.outputOptions(["-map_metadata", "-1"]);

	if (file.filename.split(".").pop() == "mp4") {
		// The index goes first, so playback starts before the whole file is down.
		ffmpegEngine.outputOptions(["-movflags", "+faststart"]);
		ffmpegEngine.videoCodec("libx264");
		ffmpegEngine.fps(30);
	}

    return ffmpegEngine;
}

async function initImageConversionEngine(file: FileData): Promise<boolean> {
	
	try {
		await sharp(file.conversionInputPath, {"animated": true, limitInputPixels: Number(getConfig(null, ["media", "maxInputPixels"])) || undefined} )
		.rotate()
		.resize({
			width: parseInt(file.newFileDimensions.split("x")[0]), 
			height: parseInt(file.newFileDimensions.split("x")[1]),
			fit: 'cover', 
		})

		.webp({ quality: 80, loop: 0 }) 
		.toFile(file.conversionOutputPath);

		return true;
  
	} catch (error) {
		logger.error(`initImageConversionEngine - Error converting image: ${file.filename}`, error);
		return false;
	}

}

const getUploadType = (req : Request): string  => {

	let uploadtype = "media";

	// v0 compatibility and v1 compatibility
	if (req.body?.type != undefined && req.body?.type != "") {uploadtype = req.body.type;}
	if (req.body?.media_type != undefined && req.body?.media_type != "") {uploadtype = req.body.media_type;}

	// v2 compatibility
	if (req.body?.uploadtype != undefined && req.body?.uploadtype != "") {uploadtype = req.body.uploadtype;}

	//Check if media_type is valid
	if (!UploadTypes.includes(uploadtype)) {
		logger.debug(`getUploadType - Incorrect uploadtype or not present: ${uploadtype} setting "media" | ${getClientInfo(req).ip}`);
		return "media";
	}
	return uploadtype;

}

const isBinarySTL = (buf: Buffer): boolean => {
	if (!buf || buf.length < 84) return false;
	// strict frame: header(80) + uint32 triCount(4) + triangles * 50 bytes.
	// The looser `(buf.length - 84) % 50 == 0` fallback false-matched any
	// random binary of the right size (JPEGs, etc).
	const triCount = buf.readUInt32LE(80);
	return 84 + (triCount * 50) === buf.length;
}

const isAsciiSTL = (buf: Buffer): boolean => {
  if (!buf || buf.length < 15) return false;
  const head = buf.subarray(0, Math.min(buf.length, 2048)).toString('utf8');
  return head.startsWith('solid') && head.includes('facet normal');
}

// file-type loops forever on some malformed files, moving back or never ahead: stop reading there.
const MAX_TYPE_SKIPS = 100000;
class SafeFileTypeParser extends FileTypeParser {
	override async fromTokenizer(tokenizer: any): Promise<FileTypeResult | undefined> {
		if (!tokenizer.skipsChecked) {
			tokenizer.skipsChecked = true;
			const ignore = tokenizer.ignore.bind(tokenizer);
			let skips = 0;
			tokenizer.ignore = async (length: number): Promise<number> => {
				if (!(length >= 0) || ++skips > MAX_TYPE_SKIPS) throw new Error("malformed file");
				return ignore(length);
			};
		}
		return super.fromTokenizer(tokenizer);
	}
}

/**
 * file-type detection that always ends.
 * @param buffer - The file.
 * @returns The type, undefined when it's not known or the file is malformed.
 */
const detectFileType = async (buffer: Buffer): Promise<FileTypeResult | undefined> => {
	try {
		return await new SafeFileTypeParser().fromBuffer(buffer);
	} catch (error) {
		logger.debug(`detectFileType - Type not detected: ${error}`);
		return undefined;
	}
};

/**
 * One name per type: "audio/ogg; codecs=opus" and audio/opus are audio/ogg, audio/x-m4a is audio/mp4.
 * @param mime - As the client or file-type says it.
 */
const plainMime = (mime: string): string => {
	const plain = String(mime || "").split(";")[0].trim().toLowerCase();
	if (plain == "audio/x-m4a" || plain == "audio/m4a") return "audio/mp4";
	return plain == "audio/opus" ? "audio/ogg" : plain;
};

/**
 * Whether a file has moving pictures. The cover of a song doesn't count.
 * @param buffer - The file.
 * @returns null when it can't be read.
 */
const hasVideo = async (buffer: Buffer): Promise<boolean | null> => {
	const probePath = path.join(getConfig(null, ["storage", "local", "tempPath"]), `probe-${crypto.randomUUID()}`);
	try {
		await fs.promises.writeFile(probePath, buffer);
		return await new Promise<boolean | null>(resolve => ffmpeg.ffprobe(probePath, (error, metadata) => {
			const streams = error ? [] : metadata.streams || [];
			if (streams.length == 0) return resolve(null);
			resolve(streams.some(stream => stream.codec_type == "video" && stream.disposition?.attached_pic != 1));
		}));
	} catch (error) {
		logger.error(`hasVideo - Could not read the file: ${error}`);
		return null;
	} finally {
		await fs.promises.rm(probePath, { force: true }).catch(() => undefined);
	}
};

const getFileMimeType = async (file : Express.Multer.File): Promise<string> => {

	const fileType: {mime: string, ext: string} = await detectFileType(file.buffer) || {mime: "", ext: ""};
	// Remember whether file-type actually identified the bytes, so the STL
	// fallback below doesn't override a real detection (a JPEG saying it's an STL).
	const sniffed = fileType.mime;

	// Image, video and audio always carry a signature file-type knows (SVG is text, so
	// it's left out). If the bytes don't match one, the client is lying about the type
	// (encrypted blobs sent as video/mp4).
	if (sniffed == "" && /^(image\/(?!svg)|video\/|audio\/)/.test(file.mimetype || "")) return "";

	// mp4, webm and ogg hold sound or video. A voice note is not a video, and a video that
	// says it's audio has to go through moderation like the rest.
	fileType.mime = plainMime(fileType.mime);
	const container = /^(?:video|audio)\/(mp4|webm|ogg)$/.exec(fileType.mime)?.[1];
	if (container) {
		const video = await hasVideo(file.buffer);
		if (video === null && fileType.mime.startsWith("audio/")) return "";
		if (video !== null) fileType.mime = `${video ? "video" : "audio"}/${container}`;
	}

	// Try to get mime type from file object.
	if (fileType.mime == "") fileType.mime = file.mimetype

	// Normalize the mime type for application/x- types
	if (fileType.mime.startsWith("application/x-")) {
		fileType.mime = fileType.mime.replace("application/x-", "application/");
	}

	// For text files without extension and mime type (LICENSE, README, etc)
	if (fileType.ext == "" && fileType.mime == "") {
		fileType.mime = 'text/plain';
	}

	// For handlebars templates containing XML
	if (fileType.mime == "application/xml" && fileType.ext == "xml" && file.mimetype == 'text/x-handlebars-template') {
		fileType.mime = 'text/x-handlebars-template';
		fileType.ext = 'hbs';
	}

	// STL is not in file-type's table; apply heuristic only when file-type
	// returned nothing, so a real JPEG/PNG/etc never gets relabelled as STL.
	if (sniffed == "" && (isBinarySTL(file.buffer) || isAsciiSTL(file.buffer))) {
		fileType.mime = 'model/stl';
		fileType.ext = 'stl';
	}

	if(!(await getAllowedMimeTypes()).includes(fileType.mime)){
		return "";
	}
	
	return fileType.mime;

}

const standardMediaConversion = (filedata : FileData , file:Express.Multer.File) :void  => {

	// Video or image conversion options
	// By the detected type: a raw PUT often says application/octet-stream, or nothing.
	const mime = filedata.originalmime || String(file.mimetype || "");
	if (mime.startsWith("video")) {
		filedata.width = getConfig(filedata.tenant, ["media", "transform", "media", "video", "width"]);
		filedata.height = getConfig(filedata.tenant, ["media", "transform", "media", "video", "height"]);
		filedata.outputoptions = '-preset veryfast';
	}
	if (mime.startsWith("image")) {
		filedata.width = getConfig(filedata.tenant, ["media", "transform", "media", "image", "width"]);
		filedata.height = getConfig(filedata.tenant, ["media", "transform", "media", "image", "height"]);
	}

	// Avatar conversion options
	if (filedata.media_type.toString() === "avatar"){
		filedata.width = getConfig(filedata.tenant, ["media", "transform", "avatar", "width"]);
		filedata.height = getConfig(filedata.tenant, ["media", "transform", "avatar", "height"]);
	}

	// Banner conversion options
	if (filedata.media_type.toString() === "banner"){
		filedata.width = getConfig(filedata.tenant, ["media", "transform", "banner", "width"]);
		filedata.height = getConfig(filedata.tenant, ["media", "transform", "banner", "height"]);
	}

	return;

}

const getMediaDimensions = async (file: string, fileData: { originalmime: string }): Promise<{ width: number; height: number }> => {

	if (file === "" || fileData === undefined) {
		logger.error(`getMediaDimensions - Error processing file: file or fileData is empty`);
		return { width: 640, height: 480 };
	}

	if (!fileData.originalmime.startsWith("image") && !fileData.originalmime.startsWith("video")) return { width: 0, height: 0 };

	return new Promise<{ width: number; height: number }>((resolve) => {
		(async () => {
			try {
				if (fileData.originalmime.startsWith("image")) {

					// From the header alone. An orientation of 5 or more is a picture lying on its side.
					const info = await sharp(file, { limitInputPixels: Number(getConfig(null, ["media", "maxInputPixels"])) || undefined }).metadata();
					const [width, height] = (info.orientation ?? 1) >= 5 ? [info.height, info.width] : [info.width, info.height];

					logger.debug(`getMediaDimensions - Image info: ${width}x${height}`);
					resolve({ width: width || 640, height: height || 480 });
					return;
				}

				ffmpeg.ffprobe(file, (err, metadata) => {
					if (err) {
						logger.debug(`getMediaDimensions - Error getting media dimensions of file: ${file}: ${err}`);
						resolve({ width: 0, height: 0 });
						return;
					}

					const videoStream = metadata.streams.find(stream => stream.codec_type === 'video');
					if (!videoStream) {
						logger.debug(`getMediaDimensions - Could not get media dimensions of file: ${file}, no video stream`);
						resolve({ width: 0, height: 0 });
						return;
					}

					let width = videoStream.width || 0;
					let height = videoStream.height || 0;

					// Rotation metadata may live on the stream itself, on `tags.rotate`,
					// or on the displaymatrix side_data depending on muxer/encoder.
					const rot = String(
						(videoStream as any).rotation ??
						videoStream.tags?.rotate ??
						(videoStream.side_data_list?.[0] as any)?.rotation ??
						0
					);
					if (rot === "90" || rot === "-90" || rot === "270" || rot === "-270") {
						[width, height] = [height, width];
					}

					logger.debug(`getMediaDimensions - Video info: ${width}x${height} rotation=${rot}`);
					resolve({ width, height });
				});
			} catch (error) {
				logger.error(`getMediaDimensions - Error processing file: ${error}`);
				resolve({ width: 640, height: 480 });
			}
		})();
	});
};

const setMediaDimensions = async (file:string, options:FileData):Promise<string> => {

	const response:string = await new Promise (async (resolve) => {

		const mediaDimensions = await getMediaDimensions(file, options);

		const mediaWidth : number = mediaDimensions.width? mediaDimensions.width: 0;
		const mediaHeight : number = mediaDimensions.height? mediaDimensions.height: 0;

		let newWidth = 640;
		let newHeight = 480;

		// Avatar and banner dimensions
		if (options.media_type == "avatar") {
			newWidth = getConfig(options.tenant, ["media", "transform", "avatar", "width"]);
			newHeight = getConfig(options.tenant, ["media", "transform", "avatar", "height"]);
			resolve(newWidth + "x" + newHeight);
			return;
		}

		if (options.media_type == "banner") {
			newWidth = getConfig(options.tenant, ["media", "transform", "banner", "width"]);
			newHeight = getConfig(options.tenant, ["media", "transform", "banner", "height"]);
			resolve(newWidth + "x" + newHeight);
			return;
		}

		// Standard media dimensions 
		if (options.originalmime.startsWith("video")) {
			newWidth = getConfig(options.tenant, ["media", "transform", "media", "video", "width"]);
			newHeight = getConfig(options.tenant, ["media", "transform", "media", "video", "height"]);
		}

		if (options.originalmime.startsWith("image")) {
			newWidth = getConfig(options.tenant, ["media", "transform", "media", "image", "width"]);
			newHeight = getConfig(options.tenant, ["media", "transform", "media", "image", "height"]);
		}
			
		if (mediaWidth == 0 || mediaHeight == 0) {
			logger.debug(`setMediaDimensions - Could not get media dimensions of file: ${options.filename} using default size (640x480)`);
			resolve("640x480");
			return;
		}

		if (mediaWidth > newWidth || mediaHeight > newHeight) {
			if (mediaWidth > mediaHeight) {
				newHeight = (mediaHeight / mediaWidth) * newWidth;
			}else{
				newWidth = (mediaWidth / mediaHeight) * newHeight;
			}
		}else{
			newWidth = mediaWidth;
			newHeight = mediaHeight;
		}

		newWidth = Math.trunc(+newWidth);
		newHeight = Math.trunc(+newHeight);

		logger.debug(`setMediaDimensions - Original dimensions: ${mediaWidth}x${mediaHeight} | New dimensions: ${newWidth}x${newHeight}`);

		resolve(newWidth + "x" + newHeight);
	});

	return response;

}

const getFileSize = (path:string, options:FileData) :number => {

	let newfilesize : number = 0;
	try{
		newfilesize = +fs.statSync(path).size;
		logger.debug(`getFileSize - New file size: ${newfilesize} bytes old size: ${options.filesize} bytes`);
		return newfilesize;
	}catch(err){
		logger.error(err);
		return 0;
	}

}


const finalizeFileProcessing = async (filedata: FileData): Promise<boolean> => {
	// Held until the row says success: a delete of this file waits, or goes first and then there is no row.
	const release = await acquireLock(`name:${filedata.filename}`);
	try{
		// Without the bytes there is nothing to publish: a row marked success with no
		// file behind it shows up in moderation and answers "not found".
		const servedPath = filedata.no_transform == true ? filedata.conversionInputPath : filedata.conversionOutputPath;
		if (!fs.existsSync(servedPath)) {
			logger.error(`finalizeFileProcessing - Processed file is missing, upload failed: ${servedPath}`);
			return false;
		}
		// The same upload sent twice at once: the first one stored the file and it is never
		// overwritten, so this row describes that one.
		const storedPath = await getStoredPath(filedata.filename);
		const bytesPath = storedPath != "" ? storedPath : servedPath;
		if (filedata.no_transform == true && getFileSize(bytesPath, filedata) != getFileSize(servedPath, filedata)) {
			logger.error(`finalizeFileProcessing - Other bytes stored under the same name, upload failed: ${filedata.filename}`);
			return false;
		}
		// active and visibility stay as they are: the file may have been hidden while it was processed.
		// Mirror final values on filedata so awaiting callers (BUD-05 sync) read them.
		const finalHash = filedata.no_transform == true ? filedata.originalhash : generatefileHashfromfile(bytesPath);
		filedata.hash = finalHash;
		const finalSize = getFileSize(bytesPath, filedata);
		if (finalHash == "" || finalSize == 0) return false;
		filedata.filesize = finalSize;
		// The size that counts is the one of the file we serve, not the one we asked for.
		if (filedata.no_transform == false && filedata.originalmime.startsWith("video")) {
			const realDimensions = await getMediaDimensions(bytesPath, filedata);
			if (realDimensions.width != 0 && realDimensions.height != 0) {
				filedata.width = realDimensions.width;
				filedata.height = realDimensions.height;
				filedata.newFileDimensions = realDimensions.width + "x" + realDimensions.height;
			} else {
				logger.warn(`finalizeFileProcessing - Could not read the dimensions of the converted file: ${filedata.filename}`);
			}
		}
		// Mime of the served bytes (converted_mime when transformed). Read by descriptors.
		filedata.mimetype = filedata.no_transform == true
			? filedata.originalmime
			: ((await getMimeType(filedata.originalmime, true)) || filedata.originalmime);
		if (!await dbUpdate('mediafiles', {'hash': finalHash, 'filesize': finalSize, 'dimensions': filedata.newFileDimensions, 'mimetype': filedata.mimetype, 'percentage': '100'}, ['id'], [filedata.fileid])) {
			logger.info(`finalizeFileProcessing - The upload was deleted while it was processed, not stored: ${filedata.filename}`);
			return false;
		}
		if (!await saveFile(filedata, servedPath)) {
			logger.error(`finalizeFileProcessing - Could not store the file, upload failed: ${filedata.filename}`);
			return false;
		}
		// Last: whoever polls the status finds the file there.
		await dbUpdate('mediafiles',{'status':'success'},['id'], [filedata.fileid]);

		if (filedata.no_transform == false) { await deleteLocalFile(filedata.conversionOutputPath);}
		await deleteLocalFile(filedata.conversionInputPath);

		await moderateFile("mediafiles", filedata.fileid, filedata.tenant);

		return true;

	}catch(err){
		logger.error(`finalizeFileProcessing - Error finalizing file processing: ${err}`);
		return false;
	}finally{
		release();
	}
}

const prepareLegacMediaEvent = async (filedata : FileData): Promise<LegacyMediaReturnMessage> => {

    const event : LegacyMediaReturnMessage = {

        result: filedata.status == "success" || filedata.status == "completed" || filedata.status == "pending" ? true : false,
		description: filedata.description,
		status: filedata.status,
		id: filedata.fileid,
		pubkey: filedata.pubkey,
		url: filedata.url,
		hash: filedata.hash,
		magnet: filedata.magnet,
		// Tags are private to the uploader's account; the field stays for old clients.
		tags: []

        }

    return event;

}

/**
 * Get the file extension from a mime type.
 * Optionally returns the converted extension if specified.
 *
 * @param mimeType - The MIME type to look up.
 * @param converted - If true, returns the converted extension instead of the original one. Default is false.
 * @returns The corresponding file extension, or undefined if not found or inactive.
 *
 * @example
 * getExtension("text/markdown") // "md"
 * getExtension("image/png", true) // "webp"
 */
const getExtension = async (mimeType: string, converted: boolean = false): Promise<string | undefined> => {
	const [fileType] = await dbMultiSelect(
		['original_extension', 'converted_extension'],
		'filetypes',
		'original_mime = ? AND active = 1',
		[mimeType]
	);
	return fileType ? (converted ? fileType.converted_extension : fileType.original_extension) : undefined;
}


/**
 * Get the MIME type from a file extension or original MIME.
 * Optionally returns the converted MIME type.
 *
 * @param input - File extension (e.g. "md") or MIME type (e.g. "text/markdown").
 * @param converted - If true, returns the converted MIME type instead of the original.
 * @returns The matching MIME type, or undefined if not found or inactive.
 *
 * @example
 * getMimeType("md") // "text/markdown"
 * getMimeType("image/png", true) // "image/webp"
 */
const getMimeType = async (input: string, converted: boolean = false): Promise<string | undefined> => {
	const [fileType] = await dbMultiSelect(
		['original_mime', 'converted_mime'],
		'filetypes',
		'(original_extension = ? OR original_mime = ?) AND active = 1',
		[input, input]
	);
	return fileType ? (converted ? fileType.converted_mime : fileType.original_mime) : undefined;
};

/**
 * Get the allowed MIME types from the database (active only).
 * 
 * @returns An array of allowed MIME types.
 * 
 * @example
 * const mimes = await getAllowedMimeTypes(); // ["image/png", "text/markdown", ...]
 */
const getAllowedMimeTypes = async (): Promise<string[]> => {
	const rows = await dbMultiSelect(
		["original_mime"],
		"filetypes",
		"active = 1",
		[],
		false
	);
	return [...new Set(rows.map(row => row.original_mime))];
};

const getVideoDuration = async (videoPath: string): Promise<number> => {
	return new Promise((resolve, reject) => {
		ffmpeg.ffprobe(videoPath, (err, metadata) => {
			if (err) {
				reject(err);
			} else {
				// "N/A" in a file that doesn't say, like the ones a browser records.
				resolve(Number(metadata.format.duration) || 0);
			}
		});
	});
};


// What a video says it lasts can be anything: these hold whatever it says.
const FRAMES_MAX = 600;
const FRAMES_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Extract frames from a video file into a directory of their own: the temp path also holds
 * the files of the uploads in progress. The caller deletes the directory.
 * @param videoPath The path to the video file
 * @param outputDir The path to the output directory
 * @param frameRate The frame rate
 * @returns The extracted frames
 **/
const extractVideoFrames = async (videoPath: string, outputDir: string): Promise<string[]> => {

	const mediaDuration = await getVideoDuration(videoPath).catch(() => 0);
	fs.mkdirSync(outputDir, { recursive: true });
	let fps: number = 1;
	if (mediaDuration > 0 && mediaDuration < 1800) {
		fps = Math.max(0.5, Math.min(500 / mediaDuration, 10));
	} else if (mediaDuration > 0) {
		fps = 600 / mediaDuration;
	}

	logger.debug(`extractVideoFrames - Extracting frames from ${videoPath} with FPS: ${fps}`);

    return new Promise((resolve) => {

        const command = ffmpeg(videoPath);
        const timer = setTimeout(() => command.kill("SIGKILL"), FRAMES_TIMEOUT_MS);
        command
            .output(path.join(outputDir, `${Math.random().toString(36).substring(7)}-frame-%04d.jpg`))
			.size("240x240")
            .videoFilter(`fps=${fps}`)	
			.outputOptions(["-threads 2", `-frames:v ${FRAMES_MAX}`])
            .on("end", () => {
                clearTimeout(timer);
                const extractedFrames = fs.readdirSync(outputDir).map(file => path.join(outputDir, file));
                // It goes on after what it said: the rest was not looked at, so it isn't answered for.
                if (extractedFrames.length >= FRAMES_MAX && !(mediaDuration * fps >= FRAMES_MAX - 1)) {
                    logger.warn(`extractVideoFrames - Longer than it says (${mediaDuration} s), left for review: ${videoPath}`);
                    return resolve([]);
                }
                logger.debug(`extractVideoFrames - Extracted frames from ${videoPath}: ${extractedFrames.length}`);
                resolve(extractedFrames);
            })
            .on("error", (err) => {
                clearTimeout(timer);
                logger.info(`extractVideoFrames - Error extracting frames from ${videoPath}: ${err}`);
                resolve([]);
            })
			.run();
    });
};


/**
 * Get the URL of a media file
 * @param type The media type (NIP96 or BLOSSOM)
 * @returns The URL of the media file
 **/
const getMediaUrl = (type: "NIP96" | "BLOSSOM", domain: string): string => {
	const environment = getConfig(null, ["environment"]);
	const useCDNPrefix = getConfig(domain, ["media", "useCDNPrefix"]);
	const returnURL = getConfig(domain, ["media", "returnURL"]);

	const hostInfo = getHostInfo(domain);

	if (returnURL)	return returnURL;
	if (environment === "development") return `${hostInfo.url}/api/v2/media`;
	if (useCDNPrefix) return `https://cdn.${hostInfo.fullHostname}`;
	if (type === "NIP96") return `https://${hostInfo.fullHostname}/media`;
	if (type === "BLOSSOM") return `https://${hostInfo.fullHostname}`;

	logger.error(`getMediaUrl - Error getting media URL, type: ${type}, domain: ${domain}`);
	return "";
}

/**
 * Get the URL of a file
 * @param filename The file name
 * @param pubkey The public key
 * @returns The URL of the file
 **/
const getFileUrl = (filename: string, pubkey : string = "", domain: string): string => {
	return `${getMediaUrl(pubkey != "" ? "NIP96" : "BLOSSOM", domain)}/${pubkey !== "" ? pubkey + "/" : ""}${filename}`;
};

export {processFile, 
		isMediaQueueFull,
		getMediaQueue, 
		drainMedia,
		getUploadType, 
		getFileMimeType, plainMime, 
		getMediaDimensions, 
		standardMediaConversion, 
		prepareLegacMediaEvent,
		getExtension,
		getMimeType,
		getAllowedMimeTypes,
		extractVideoFrames, 
		getFileUrl,
		getMediaUrl};