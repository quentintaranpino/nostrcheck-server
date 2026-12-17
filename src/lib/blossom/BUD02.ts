import { BlobDescriptor } from "../../interfaces/blossom.js";
import { FileData } from "../../interfaces/media.js";
import { getFileUrl, getMimeType } from "../media.js";
import { PrepareNIP94_event } from "../nostr/NIP94.js";

// NIP-94 tags returned in the descriptor (BUD-08). Our own extras stay out.
const NIP94_TAGS = new Set(["url", "m", "x", "ox", "size", "dim", "magnet", "blurhash"]);

// https://github.com/hzrd149/blossom/blob/master/buds/02.md

/**
 * Name a blob is served under: its sha256 and the extension of the stored file
 * (`.bin` when there is none, as BUD-10 does).
 *
 * @param hash - The sha256 of the served bytes.
 * @param filename - The stored filename.
 * @returns `<hash>.<ext>`.
 */
const getBlobFilename = (hash: string, filename: string): string => {
    const ext = filename.includes(".") ? filename.split(".").pop() : "";
    return `${hash}.${ext || "bin"}`;
}

/**
 * Blob type for a descriptor, falling back to application/octet-stream (BUD-02).
 *
 * @param types - Candidate MIME types in order of preference.
 * @returns The first non-empty one, or application/octet-stream.
 */
const getBlobType = (...types: (string | undefined | null)[]): string => {
    return types.find(type => typeof type == "string" && type != "") || "application/octet-stream";
}

const prepareBlobDescriptor = async (filedata : FileData): Promise<BlobDescriptor> => {

    // Descriptor must describe served bytes, not the input. A transformed file
    // (PUT /media) is stored under the upload hash; its URL carries the final one.
    const sha256 = filedata.hash || filedata.originalhash;
    filedata.url = getFileUrl(getBlobFilename(sha256, filedata.filename), undefined, filedata.tenant);

    const event : BlobDescriptor = {

        status: filedata.status,
        message: filedata.description,
        url: filedata.url,
        sha256: sha256,
        size: filedata.filesize,
        type: getBlobType(filedata.mimetype || filedata.originalmime || await getMimeType(filedata.filename.split('.').pop() || '')),
        uploaded: filedata.date,
        blurhash: filedata.blurhash,
        dim: filedata.width + "x" + filedata.height,
        payment_request: filedata.payment_request,
        visibility: filedata.visibility,
        nsfw: filedata.nsfw,
        nip94: (await PrepareNIP94_event(filedata)).tags.filter(tag => NIP94_TAGS.has(tag[0]) && tag[1] && tag[1] != "0x0"),
    }

    return event;

}

export { prepareBlobDescriptor, getBlobFilename, getBlobType };