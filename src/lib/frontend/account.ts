import { AccountKind, AccountSummary, AccountUploads } from "../../interfaces/account.js";

// What the account pages share: their side menu, how they write sizes and
// sums, and the figures of Statistics. No database here, so it can be tested.

const GB = 1024 * 1024 * 1024;

// `group` heads the pages whose data lives on Nostr, signed by the person, not on this server.
const ACCOUNT_VIEWS = [
	{ key: "overview", label: "Home", href: "/account", icon: "home", title: "Your account", module: "", group: "" },
	{ key: "files", label: "Files", href: "/account/files", icon: "image", title: "Your files", module: "media", group: "" },
	{ key: "stats", label: "Statistics", href: "/account/stats", icon: "chart", title: "Statistics", module: "", group: "" },
	{ key: "addresses", label: "Addresses", href: "/account/addresses", icon: "at", title: "Your addresses", module: "", group: "" },
	{ key: "invites", label: "Invites", href: "/account/invites", icon: "users", title: "Your invites", module: "invites", group: "" },
	{ key: "profile", label: "Profile", href: "/account/profile", icon: "user", title: "Your Nostr profile", module: "", group: "On Nostr" },
	{ key: "relays", label: "Relays", href: "/account/relays", icon: "relay", title: "Your relays", module: "", group: "On Nostr" },
	{ key: "servers", label: "Media servers", href: "/account/servers", icon: "server", title: "Your media servers", module: "", group: "On Nostr" },
] as const;

type AccountView = typeof ACCOUNT_VIEWS[number]["key"];

/**
 * The side menu of the account area.
 * @param current - The page being shown.
 * @param modules - Names of the active modules of the host, and "invites" when the person can invite.
 */
const accountNav = (current: AccountView, modules: string[]) =>
	ACCOUNT_VIEWS.filter(view => view.module == "" || modules.includes(view.module)).map(view => ({ ...view, current: view.key == current }));

const formatBytes = (value: number): string => {
	const n = Number(value) || 0;
	// Almost one is one: not "1024.0 MB".
	if (n >= GB * 0.9995) return `${(n / GB).toFixed(2)} GB`;
	if (n >= 1048576) return `${(n / 1048576).toFixed(1).replace(".0", "")} MB`;
	if (n >= 1024) return `${Math.round(n / 1024)} KB`;
	return `${n} B`;
};

/** Formatters the templates use, as `fmt`. */
const accountFormat = {
	bytes: formatBytes,
	// Quota sizes are whole GB most of the time: "5 GB", not "5.00 GB".
	size: (n: number): string => n % GB == 0 ? `${n / GB} GB` : formatBytes(n),
	sats: (n: number): string => `${Number(n || 0).toLocaleString("en")} sats`,
	count: (n: number): string => Number(n || 0).toLocaleString("en"),
	day: (seconds: number): string => seconds ? new Date(seconds * 1000).toLocaleDateString("en", { year: "numeric", month: "short", day: "numeric" }) : "",
};

/**
 * How full the storage of a key is, for the meters: null without quotas. The
 * scale runs to whichever is larger, the limit or what is used, so an excess
 * shows as its own segment past the free tier tick.
 */
const storageMeter = (storage: AccountSummary["storage"]) => {
	const quota = storage.quota;
	if (!quota) return null;
	const limit = quota.free + quota.extra;
	const used = Number(storage.bytes || 0);
	const scale = Math.max(limit, used) || 1;
	const pct = (n: number): number => Math.round(Math.max(0, n) / scale * 1000) / 10;
	const over = used > limit;
	return {
		limit, used, over,
		// Near the limit warns on the free tier only: right after paying for extra it would be noise.
		tone: over ? "over" : !quota.extra && used >= limit * 0.8 ? "near" : "ok",
		now: Math.min(100, Math.round(used / (limit || 1) * 100)),
		base: pct(Math.min(used, quota.free)),
		extra: pct(Math.min(used, limit) - quota.free),
		excess: pct(used - limit),
		tick: scale > quota.free ? pct(quota.free) : null,
	};
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long the storage in use is covered: what is already paid plus the months
 * the balance reaches for, at 30 days each. Nothing is charged by itself, so
 * this is what the sats are enough for, not a renewal.
 * @returns `free` when the use fits in what every key gets, the day it is
 * covered until (`balance`: thanks to the balance too), or null without quotas or
 * over the limit, where the notice says what to pay.
 */
const storageCover = (storage: AccountSummary["storage"], balance: number): { free: boolean; until: Date | null; balance: boolean } | null => {
	const quota = storage.quota;
	if (!quota) return null;
	const used = Number(storage.bytes || 0);
	if (used <= quota.free) return { free: true, until: null, balance: false };

	const monthly = Math.ceil((used - quota.free) / GB) * quota.pricePerGbMonth;
	if (used > quota.free + quota.extra || !quota.paidUntil || monthly <= 0) return null;
	const months = Math.floor(Math.max(0, balance) / monthly);
	return { free: false, until: new Date(new Date(quota.paidUntil).getTime() + months * 30 * DAY_MS), balance: months > 0 };
};

const KINDS = [
	{ key: "image", label: "Images" },
	{ key: "video", label: "Videos" },
	{ key: "audio", label: "Audio" },
	{ key: "other", label: "Other" },
];

/** The four kinds in a fixed order, the missing ones at zero. */
const fillKinds = (rows: { kind: string; files: number; bytes: number }[]): AccountKind[] =>
	KINDS.map(kind => {
		const row = rows.find(r => r.kind == kind.key);
		return { ...kind, files: Number(row?.files) || 0, bytes: Number(row?.bytes) || 0 };
	});

type Range = "30d" | "12w" | "12m";
const RANGES: { key: Range; label: string; every: string }[] = [
	{ key: "30d", label: "30 days", every: "day" },
	{ key: "12w", label: "12 weeks", every: "week" },
	{ key: "12m", label: "12 months", every: "month" },
];
const readRange = (value: unknown): Range => RANGES.find(range => range.key == value)?.key || "30d";

const dayKey = (date: Date): string => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

// The first day of every bar, oldest first. Weeks end today, months are calendar months.
const rangeStarts = (range: Range, now: Date): Date[] => {
	const day = (back: number): Date => new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
	if (range == "30d") return Array.from({ length: 30 }, (_, i) => day(29 - i));
	if (range == "12w") return Array.from({ length: 12 }, (_, i) => day((11 - i) * 7 + 6));
	return Array.from({ length: 12 }, (_, i) => new Date(now.getFullYear(), now.getMonth() - 11 + i, 1));
};

/**
 * Uploads per day, week or month, with the empty ones in between.
 * @param rows - One per day with uploads: day as YYYY-MM-DD.
 */
const uploadsByRange = (rows: { day: string; files: number; bytes: number }[], range: Range, now: Date): AccountUploads[] => {
	const starts = rangeStarts(range, now);
	const keys = starts.map(dayKey);
	const months = range == "12m";
	const bars: AccountUploads[] = starts.map(start => ({
		label: start.toLocaleDateString("en", months ? { month: "short", year: "numeric" } : { month: "short", day: "numeric" }),
		short: start.toLocaleDateString("en", months ? { month: "short" } : { month: "short", day: "numeric" }),
		files: 0,
		bytes: 0,
	}));
	for (const row of rows) {
		// The last bar that starts on or before that day; ISO days compare as text.
		let at = -1;
		for (let i = 0; i < keys.length && keys[i] <= row.day; i++) at = i;
		if (at == -1) continue;
		bars[at].files += Number(row.files) || 0;
		bars[at].bytes += Number(row.bytes) || 0;
	}
	return bars;
};

/** A round, even number at or above the tallest bar, so the scale and its half read well. */
const chartTop = (max: number): number => {
	if (max <= 4) return 4;
	const step = 10 ** Math.floor(Math.log10(max));
	return [1, 2, 4, 6, 8, 10, 20].map(n => n * step).find(n => n >= max && n % 2 == 0) || max;
};

export { ACCOUNT_VIEWS, RANGES, accountFormat, accountNav, chartTop, dayKey, fillKinds, rangeStarts, readRange, storageCover, storageMeter, uploadsByRange };
export type { AccountView, Range };
