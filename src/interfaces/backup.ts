type BackupEvery = "day" | "week" | "month";
type BackupPart = "relay" | "database" | "settings" | "files";

interface BackupPartFile {
	part: BackupPart;
	file: string;
	bytes: number;
	sha256: string;
}

// What backup.json says of a copy, next to its files. Also an entry of the history.
interface BackupRecord {
	// Name of its folder, "" when it failed.
	name: string;
	// Milliseconds.
	at: number;
	took: number;
	version: string;
	locked: boolean;
	parts: BackupPartFile[];
	error: string;
}

interface BackupKeep { daily: number; weekly: number; monthly: number }

interface BackupOptions {
	// Folder of the server and the one where the copies go.
	root: string;
	folder: string;
	version: string;
	parts: BackupPart[];
	keep: BackupKeep;
	// Gigabytes that have to stay free.
	minFreeGB: number;
	// Locks the files when it isn't empty.
	password: string;
	database: { host: string; port?: number; user: string; password: string; database: string };
	relayPath: string;
	// The events are only in LMDB: the old tables of the database are not worth copying.
	relayOnly: boolean;
	mediaPath: string;
	// Also the files nobody has reviewed.
	unreviewed: boolean;
}

// What decides which uploaded files go in a copy.
interface UploadLists {
	files: { pubkey: string; filename: string; original_hash: string | null; hash: string | null; localPath: string | null }[];
	// Hashes and names of the banned files, and keys of the banned people.
	banned: Set<string>;
	people: Set<string>;
}

interface BackupState {
	running: boolean;
	// What it is copying now.
	part: BackupPart | "";
	next: number;
	sameDisk: boolean;
	folder: string;
	history: BackupRecord[];
}

const backupParts: BackupPart[] = ["relay", "database", "settings", "files"];

export { BackupEvery, BackupPart, BackupPartFile, BackupRecord, BackupKeep, BackupOptions, BackupState, UploadLists, backupParts };
