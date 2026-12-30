import { accountDomains } from "./accounts.js";
import { logger, logRepeated } from "./logger.js";
import { getConfig, isModuleEnabled } from "./config/core.js";
import { dbMultiSelect, dbSelect, dbUpsert } from "./database/core.js";
import { formatAccountNumber, getKeyBalance, payFromBalance } from "./payments/core.js";
import { initRedis } from "./redis/client.js";
import { StorageQuota } from "../interfaces/account.js";
import { acquireLock } from "./storage/locks.js";
import { sizeText } from "./frontend/size.js";

const redisCore = await initRedis(0, false);

const GB = 1024 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
// One payment covers this many days; the price is per 30 days.
const PERIOD_DAYS = 30;

interface QuotaSettings {
	enabled: boolean;
	anonymousGB: number;
	registeredGB: number;
	pricePerGbMonth: number;
	maxPaidGB: number;		// the most extra a key can buy, 0 when none is sold
}

interface PaidExtra {
	extrabytes: number;
	paiduntil: Date | null;
}

interface QuotaState extends StorageQuota {
	registered: boolean;
	used: number;
	limit: number;
	needGb: number;			// whole GB of extra the current use needs, 0 when it fits
}

/**
 * One limit for every domain but the free space of an address, that each one can give more or less of.
 * Files carry no domain: with addresses on several, the highest counts for all of them (getQuota).
 * @param domains - Where the addresses are. None, what the server gives.
 */
const quotaSettings = (domains: string[] = []): QuotaSettings => ({
	enabled: [true, "true", 1, "1"].includes(getConfig(null, ["media", "quota", "enabled"])),
	anonymousGB: Math.max(0, Number(getConfig(null, ["media", "quota", "anonymousGB"])) || 0),
	registeredGB: Math.max(0, ...(domains.length > 0 ? domains : [null]).map(domain => Number(getConfig(domain, ["media", "quota", "registeredGB"])) || 0)),
	pricePerGbMonth: Math.max(0, Math.round(Number(getConfig(null, ["media", "quota", "pricePerGbMonth"])) || 0)),
	maxPaidGB: Math.max(0, Math.floor(Number(getConfig(null, ["media", "quota", "maxPaidGB"])) || 0)),
});

// The sizes offered, as whole GB of extra storage.
const OFFERS_GB = [1, 5, 10, 25, 50, 100, 250, 500, 1000];

// What is left of a paid period, from 1 (just paid) to 0.
const periodLeft = (paid: PaidExtra | null, now: Date): number =>
	paid?.paiduntil ? Math.max(0, Math.min(1, (paid.paiduntil.getTime() - now.getTime()) / (PERIOD_DAYS * DAY_MS))) : 0;

/** What having `gb` of extra for a new period costs, less what is left of the one running. */
const extraPrice = (gb: number, settings: QuotaSettings, paid: PaidExtra | null, now: Date): number =>
	Math.max(0, Math.ceil(gb * settings.pricePerGbMonth - (paid ? paid.extrabytes / GB : 0) * settings.pricePerGbMonth * periodLeft(paid, now)));

/**
 * The quota for a key, from what it uses and what it paid. Pure, so it can be tested.
 * `due` buys the whole extra the current use needs for a new period; what is
 * left of a running period is discounted, so paying early loses nothing.
 */
const computeQuota = (used: number, registered: boolean, settings: QuotaSettings, paid: PaidExtra | null, now: Date): QuotaState => {
	const free = Math.round((registered ? settings.registeredGB : settings.anonymousGB) * GB);
	const running = !!paid && !!paid.paiduntil && paid.paiduntil.getTime() > now.getTime();
	const extra = running ? Math.max(0, paid!.extrabytes) : 0;
	const limit = free + extra;
	const needGb = used > limit ? Math.ceil((used - free) / GB) : 0;

	const due = registered && needGb > 0 ? extraPrice(needGb, settings, paid, now) : 0;
	// What it can buy: never less than it uses or already has, up to what the server sells.
	const least = Math.max(1, Math.ceil(extra / GB), Math.ceil((used - free) / GB));
	// The same again makes sense once some of the period has gone.
	const justPaid = periodLeft(paid, now) > 0.9;
	const offers = registered && settings.pricePerGbMonth > 0
		? OFFERS_GB.filter(gb => gb >= least && gb <= settings.maxPaidGB && !(justPaid && gb == extra / GB)).slice(0, 5).map(gb => ({ gb, price: extraPrice(gb, settings, paid, now) }))
		: [];

	return {
		registered,
		used,
		limit,
		needGb,
		free,
		extra,
		paidUntil: running ? paid!.paiduntil!.toISOString() : null,
		pricePerGbMonth: settings.pricePerGbMonth,
		due,
		offers,
	};
};

// DATETIME columns are read back as local time (mysql2 default), so they are written as local time too.
const localDatetime = (date: Date): string => {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};

// Status of the rows with no file behind them: a failed upload, or one waiting for its invoice.
const UNSTORED_STATUS = ["error", "failed", "unpaid"];

/**
 * What a key uses: the size of each of its files as stored (as received until it is processed).
 * A file several keys uploaded counts for each of them.
 */
const getUsedBytes = async (pubkey: string): Promise<number> =>
	Number(await dbSelect(`SELECT COALESCE(SUM(filesize), 0) AS bytes FROM mediafiles WHERE pubkey = ? AND active = '1' AND status NOT IN (${UNSTORED_STATUS.map(() => "?").join(", ")})`, "bytes", [pubkey, ...UNSTORED_STATUS])) || 0;

const getPaidExtra = async (pubkey: string): Promise<PaidExtra | null> => {
	const rows = await dbMultiSelect(["extrabytes", "paiduntil"], "storagequota", "pubkey = ?", [pubkey], true);
	if (rows.length == 0) return null;
	const until = rows[0].paiduntil ? new Date(rows[0].paiduntil) : null;
	return { extrabytes: Number(rows[0].extrabytes) || 0, paiduntil: until && !isNaN(until.getTime()) ? until : null };
};

/**
 * The quota state of a key, or null when quotas are off.
 */
const getQuota = async (pubkey: string): Promise<QuotaState | null> => {
	if (!quotaSettings().enabled || !pubkey) return null;
	const [used, domains, paid] = await Promise.all([getUsedBytes(pubkey), accountDomains(pubkey), getPaidExtra(pubkey)]);
	return computeQuota(used, domains.length > 0, quotaSettings(domains), paid, new Date());
};

// Bytes let in per key that have no row yet, so uploads sent at once can't all fit in the same gap.
const reserved = new Map<string, number>();

/**
 * checkUploadQuota that keeps the room it found until the row of the upload counts by itself.
 * Insert the row and release holding the lock `quota:<pubkey>`, or both could count at once.
 *
 * @returns The refusal, or null and a release that can be called more than once.
 */
const reserveUploadQuota = async (pubkey: string, incoming: number, host: string): Promise<{ refusal: string | null, release: () => void }> => {
	const unlock = await acquireLock(`quota:${pubkey}`);
	try {
		const refusal = await checkUploadQuota(pubkey, incoming, host);
		if (refusal) return { refusal, release: () => undefined };

		reserved.set(pubkey, (reserved.get(pubkey) || 0) + incoming);
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			const left = (reserved.get(pubkey) || 0) - incoming;
			if (left > 0) reserved.set(pubkey, left);
			else reserved.delete(pubkey);
		};
		return { refusal: null, release };
	} finally {
		unlock();
	}
};

/**
 * Whether a key may store `incoming` more bytes. Null when it may, otherwise the
 * reason for the uploader. The server's own key is never limited.
 */
const checkUploadQuota = async (pubkey: string, incoming: number, host: string): Promise<string | null> => {
	if (pubkey == getConfig(host, ["server", "pubkey"])) return null;
	const quota = await getQuota(pubkey);
	if (!quota || quota.used + (reserved.get(pubkey) || 0) + incoming <= quota.limit) return null;

	const settings = quotaSettings([host]);
	logRepeated("warn", `quota:${pubkey}`, `checkUploadQuota - Refused: ${sizeText(quota.used)} used + ${sizeText(incoming)} incoming, limit ${sizeText(quota.limit)}, ${quota.registered ? "with" : "without"} an address | ${pubkey}`);
	if (!quota.registered) {
		return `Storage full: ${sizeText(quota.used)} of ${sizeText(quota.limit)} used. Keys without an address get ${settings.anonymousGB} GB; register one for ${settings.registeredGB} GB.`;
	}
	return `Storage full: ${sizeText(quota.used)} of ${sizeText(quota.limit)} used. Extra storage is ${settings.pricePerGbMonth} sats per GB per month, from https://${host}/account`;
};

interface PayResult { status: "success" | "error"; code: number; message: string }

/**
 * Pays the extra storage a key needs from the balance of its addresses, oldest
 * first, and sets it for a new period. `amount` is the sum the page showed: if it
 * changed meanwhile nothing is paid. One payment per key at a time.
 *
 * @param gb - The extra to have, one of the offers. Without it, what the current use needs.
 */
const payStorageFromBalance = async (pubkey: string, host: string, amount: number, gb?: number): Promise<PayResult> => {
	if (!isModuleEnabled("payments", host)) return { status: "error", code: 403, message: "Payments are not enabled" };

	const lockKey = `quota:pay:${pubkey}`;
	if (!await redisCore.setNX(lockKey, "1", 60)) return { status: "error", code: 409, message: "A payment for this key is already running" };

	try {
		const quota = await getQuota(pubkey);
		if (!quota) return { status: "error", code: 403, message: "Storage quotas are not enabled" };
		if (!quota.registered) return { status: "error", code: 403, message: "Register an address to pay for extra storage" };
		const offer = gb === undefined ? { gb: quota.needGb, price: quota.due } : quota.offers.find(o => o.gb === gb);
		if (!offer) return { status: "error", code: 400, message: "That much storage is not for sale" };
		if (offer.price <= 0) return { status: "error", code: 400, message: "Nothing to pay" };
		// The price goes up by the minute while a period runs: the sum shown a moment ago still
		// stands, and it is the one charged.
		const price = Math.round(Number(amount));
		if (!(price > 0) || Math.abs(price - offer.price) > Math.max(2, offer.price / 100)) return { status: "error", code: 409, message: "The amount changed, reload the page" };

		const rows = await dbMultiSelect(["id"], "registered", "hex = ? ORDER BY id ASC", [pubkey], false);
		const accounts = rows.map(row => formatAccountNumber(Number(row.id)));
		const total = await getKeyBalance(host, pubkey);
		if (total < price) return { status: "error", code: 402, message: `Not enough balance: ${price} sats needed, ${total} available` };

		// The sats and the storage go together: without one there is no other.
		const until = new Date(Date.now() + PERIOD_DAYS * DAY_MS);
		const comments = `Storage: ${offer.gb} GB extra until ${until.toISOString().slice(0, 10)}`;
		const paid = await payFromBalance(host, accounts, price, comments, conn => conn.execute(
			"INSERT INTO storagequota (pubkey, extrabytes, paiduntil) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE extrabytes = VALUES(extrabytes), paiduntil = VALUES(paiduntil)",
			[pubkey, offer.gb * GB, localDatetime(until)]));
		if (!paid) return { status: "error", code: 500, message: "The payment could not be completed. Nothing was taken from your balance" };

		logger.info(`payStorageFromBalance - ${price} sats for ${offer.gb} GB until ${until.toISOString()} | ${pubkey}`);
		return { status: "success", code: 200, message: `${offer.gb} GB of extra storage until ${until.toISOString().slice(0, 10)}` };
	} finally {
		await redisCore.del(lockKey);
	}
};

export { GB, QuotaSettings, QuotaState, computeQuota, getQuota, getUsedBytes, UNSTORED_STATUS, checkUploadQuota, reserveUploadQuota, payStorageFromBalance, quotaSettings };
