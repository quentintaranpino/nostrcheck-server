import { FileData } from "../../interfaces/media.js";
import { getConfig } from "../config/core.js";
import { dbMultiSelect, dbSelect, dbUpdate } from "../database/core.js";
import { getHashedPath } from "../hash.js";
import { logger } from "../logger.js";
import { copyLocalFile, createLocalFolder, getLocalFile, deleteLocalFile, deleteLocalThumbnails } from "./local.js";
import { deleteRemoteFile, getRemoteFile, saveRemoteFile } from "./remote.js";
import { acquireLock } from "./locks.js";
import fs from "fs";
import path from "path";

/**
 * Save file to storage (local or remote)
 * @param filedata File data
 * @param originPath Origin path
 * @returns Promise<boolean>
 */
const saveFile = async (filedata: FileData, originPath : string) : Promise<boolean> => {
    
    logger.debug(`saveFile - Saving file: ${filedata.filename}, storage type: ${getConfig(null, ["storage", "type"])}`);    

    if (getConfig(null, ["storage", "type"]) === "local") {

        const hashpath = await getHashedPath(filedata.filename);

        const mediaPath = getConfig(null, ["storage", "local", "mediaPath"]) + hashpath;
        const filePath = mediaPath + "/" + filedata.filename;

        if(!await createLocalFolder(mediaPath)){
            logger.error(`saveFile - Error creating folder: ${mediaPath}`);
            return false;   
	    }

        if (!await getLocalFile(filePath)) {

            if (!await copyLocalFile(originPath, filePath)){
                logger.error(`saveFile - Error copying file to disk: ${filePath}`);
                return false;
            }
        }

        // save local path to database
		const updateLocalPath = await dbUpdate('mediafiles',{'localPath':hashpath}, ['filename'], [filedata.filename]);
        if (!updateLocalPath)  return false;

        return true;

    }

    if (getConfig(null, ["storage", "type"]) === "remote") {
        return saveRemoteFile(originPath, filedata);
    } 

    return false;
}

/**
 * Get file path
 * @param fileName or hash
 * @returns Promise<string>
 */
const getFilePath = async (value: string) : Promise<string> => {

    logger.debug(`getFilePath - Checking file exist: ${value}, storage type: ${getConfig(null, ["storage", "type"])}`);    

    const result  = await dbMultiSelect(["localPath", "filename"],
        "mediafiles",
        "(filename = ? or original_hash = ?) and localPath is not null",
        [value, value]);

    if (result.length === 0) {return "";}

    const {localPath, filename} = result[0];

    if (getConfig(null, ["storage", "type"]) === "local") {

        const mediaPath = getConfig(null, ["storage", "local", "mediaPath"]);

        if (await getLocalFile(mediaPath + localPath +  "/" + filename)){
            return mediaPath + localPath +  "/" + filename;
        }

    }

    if (getConfig(null, ["storage", "type"]) === "remote") {
    
        return await getRemoteFile(filename);
    }

    return ""; 
}

/**
 * Path of a local file from the localPath of its mediafiles row, for callers
 * that already have the row: getFilePath asks the database for it again.
 * Doesn't check the disk, the caller's stat does.
 * @param localPath localPath of the row
 * @param filename File name
 * @returns The path, or "" when storage is not local or the row has no localPath.
 */
const getLocalFilePath = (localPath: string | null | undefined, filename: string) : string => {

    if (!localPath || !filename || getConfig(null, ["storage", "type"]) !== "local") return "";

    return getConfig(null, ["storage", "local", "mediaPath"]) + localPath + "/" + filename;
}

/**
 * Path of a stored file from its name alone (the folder comes from the name), without the
 * database: rows still being processed have no localPath.
 * @param filename Stored name
 * @returns The path, or "" when there is no such file or storage is not local.
 */
const getStoredPath = async (filename: string) : Promise<string> => {
    const filePath = getLocalFilePath(await getHashedPath(filename), filename);
    return filePath != "" && await getLocalFile(filePath) ? filePath : "";
}

/**
 * Name to store an upload under. An untouched file and its converted version are named after
 * the same upload hash, and share the extension too when the type doesn't change (webp, mp4).
 * The first one keeps <hash>.<ext>; the other takes <hash>.o.<ext> (original) or
 * <hash>.c.<ext> (converted).
 * @param name <hash>.<ext>
 * @param converted Whether this upload is converted
 * @param storedSize Size of the file stored under that name, or -1 when there is none
 * @param uploadSize Size of the upload as received
 * @param rowHashes Served hash of the rows that use the name: "" while it is converted
 */
const pickStoredName = (name: string, converted: boolean, storedSize: number, uploadSize: number, rowHashes: (string | null)[]) : string => {

    // The bytes on disk decide. Rows only when there are none: they are being processed or unpaid.
    const hash = name.split(".")[0];
    const takenByOther = storedSize >= 0
        ? (storedSize == uploadSize) == converted
        : rowHashes.some(rowHash => rowHash != null && (rowHash == hash) == converted);

    return takenByOther ? `${hash}.${converted ? "c" : "o"}${path.extname(name)}` : name;
}

/**
 * pickStoredName with what is stored now. Call it holding the `hash:` lock of the upload.
 */
const getUploadName = async (name: string, converted: boolean, uploadSize: number) : Promise<string> => {
    const storedPath = await getStoredPath(name);
    const storedSize = storedPath != "" ? await fs.promises.stat(storedPath).then(stat => stat.size, () => -1) : -1;
    const rows = await dbMultiSelect(["hash"], "mediafiles", "filename = ?", [name], false, "LIMIT 20");
    return pickStoredName(name, converted, storedSize, uploadSize, rows.map(row => row.hash));
}

/**
 * Deletes a stored file if the given mediafiles row is the only one that uses it, and then the row.
 * Takes turns with uploads of the same file: see locks.ts.
 * @param id Row that is going away
 * @param filename Its stored name
 * @param deleteRow Deletes the row. Left out when the caller does it later
 * @returns "gone" when the row no longer exists, "storage" or "row" for what could not be deleted
 */
const deleteStoredFile = async (id: string | number, filename: string, deleteRow?: () => Promise<boolean>) : Promise<{ status: "success" | "gone" | "storage" | "row", fileDeleted: boolean }> => {

    const release = await acquireLock(`name:${filename}`);
    try {
        // This row first. Another delete may have taken it already, and then the file belongs to the rest.
        const rows = await dbMultiSelect(["id"], "mediafiles", "filename = ? ORDER BY (id = ?) DESC", [filename, id], false, "LIMIT 2");
        if (rows.length == 0 || String(rows[0].id) != String(id)) return { status: "gone", fileDeleted: false };

        const isLast = rows.length == 1;
        if (isLast && !await deleteFile(filename)) return { status: "storage", fileDeleted: false };
        if (deleteRow && !await deleteRow()) return { status: "row", fileDeleted: isLast };
        return { status: "success", fileDeleted: isLast };
    } finally {
        release();
    }
}

/**
 * Delete file
 * @param fileName File name
 * @param forceLocal Force local
 * @returns Promise<boolean>
 */
const deleteFile = async (fileName: string, forceLocal : boolean = false) : Promise<boolean> => {
    
    logger.debug(`deleteFile - Deleting file: ${fileName}, storage type: ${getConfig(null, ["storage", "type"])}`);    

    if (getConfig(null, ["storage", "type"]) === "local" || forceLocal) {

        const mediaPath = getConfig(null, ["storage", "local", "mediaPath"]);
        // Not every row of a file has its localPath: one still being processed doesn't.
        const localPath = await dbSelect("SELECT localPath FROM mediafiles WHERE filename = ? AND localPath IS NOT NULL AND localPath <> ''", "localPath", [fileName]) || await getHashedPath(fileName);
        const filePath = mediaPath + localPath +  "/" + fileName;

        // A thumbnail is a copy of the file: it goes with it, banned files included.
        // After the original, so a thumbnail generated meanwhile finds it gone and drops itself.
        if (await getLocalFile(filePath)){
            const deleted = await deleteLocalFile(filePath);
            await deleteLocalThumbnails(filePath);
            return deleted;
        }
        await deleteLocalThumbnails(filePath);

        // Not on disk (cleaned by hand, lost, or a null localPath): there is
        // nothing left to unlink, and failing here pins the database record
        // forever. Deleting something already gone is a success.
        logger.info(`deleteFile - File not found on disk, treating as already deleted: ${fileName}`);
        return true;

    }

    if (getConfig(null, ["storage", "type"]) === "remote") {
        return deleteRemoteFile(fileName);
    }

    return false;
}

export { saveFile, getFilePath, getLocalFilePath, getStoredPath, pickStoredName, getUploadName, deleteFile, deleteStoredFile };
