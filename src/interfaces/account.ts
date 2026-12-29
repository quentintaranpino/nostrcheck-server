// `unpaid` is what a name that only waits for its payment costs, in sats.
interface AccountAddress { id: number; username: string; domain: string; active: boolean; unpaid: number; registered: number; balance: number; current: boolean }

// Paid storage for a key. Sizes in bytes, prices in sats.
interface StorageQuota {
	free: number;				// what every key gets
	extra: number;				// paid on top of free, valid until paidUntil
	paidUntil: string | null;	// ISO date the paid extra lapses, null if none
	pricePerGbMonth: number;
	due: number;				// what it costs to cover the current excess
	offers: { gb: number; price: number }[];	// extra storage it can buy, and what each costs now
}

// What the account page may offer.
interface AccountCapabilities {
	deposit: boolean;			// POST /api/v2/account/deposit
	payWithBalance: boolean;	// POST /api/v2/account/storage/pay
}

interface AccountSummary {
	pubkey: string;
	npub: string;
	addresses: AccountAddress[];
	lightning: { enabled: boolean; redirect: string };
	storage: { bytes: number; files: number; quota: StorageQuota | null };
	balance: number;			// what it can spend
	maxBalance: number;
	payments: boolean;
	capabilities: AccountCapabilities;
}

// Files of one kind: image, video, audio or other.
interface AccountKind { key: string; label: string; files: number; bytes: number }

// One bar of a chart: uploads, or downloads (files is the count then, bytes 0).
interface AccountUploads { label: string; short: string; files: number; bytes: number }

// A file as components/recent-files and the shared viewer need it.
interface AccountFile { url: string; filename: string; mimetype: string; ext: string; hash: string; dimensions: string; pubkey: string; filesize: number; created: number; hidden: boolean; tags: string[] }

interface AccountStats {
	uploads: AccountUploads[];
	largest: AccountFile[];
	downloads: AccountUploads[];
	mostDownloaded: (AccountFile & { downloads: number })[];
	// First day with downloads on this server (YYYY-MM-DD), empty when there are none yet.
	downloadsSince: string;
	// Events of the key this relay keeps, by kind; null when the relay is off.
	events: { notes: number; reactions: number; reposts: number; other: number; total: number } | null;
}

// Downloads of a period, and the same before their files are read.
type Downloads = Pick<AccountStats, "downloads" | "mostDownloaded" | "downloadsSince">;
type DownloadCounts = Omit<Downloads, "mostDownloaded"> & { top: { hash: string; total: number }[] };

export { Downloads, DownloadCounts, AccountKind, AccountUploads, AccountFile, AccountStats, AccountAddress, StorageQuota, AccountCapabilities, AccountSummary };

/** An address a key could still get on another domain of this server. */
export interface AddressOffer {
	domain: string;
	state: "free" | "taken" | "short" | "long";
	// In sats, paid once. 0 when the domain doesn't charge.
	price: number;
	// What its longest names cost.
	from: number;
	min: number;
	max: number;
	invite: boolean;
	color: string;
}
