import { ResultMessagev2 } from "./server";

enum BUDKinds {
	BUD11_auth = 24242,
	BUD09_report = 1984,
}

// Allowed NIP-56 report types plus `csam` (treated as the most severe report
// class: covered blobs are auto-hidden until an admin reviews them).
// Anything outside this set is normalised to "other".
const BUD09_reportTypes = ["nudity", "malware", "profanity", "illegal", "spam", "csam", "other"];

interface BlobDescriptor extends ResultMessagev2{
    url: string;
    sha256: string;
    size: number;
    type?: string;
    uploaded: number;
    blurhash: string;
    dim: string;
    payment_request?: string;
    visibility?: number;
    // Extra field, same as visibility. Public listings never carry nsfw blobs, so
    // this only ever reads 1 on the owner's own listing, which is exactly who
    // needs to know.
    nsfw?: number;
    // BUD-08: NIP-94 tags for the blob.
    nip94?: string[][];
}



export { BUDKinds, BUD09_reportTypes, BlobDescriptor };