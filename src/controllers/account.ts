import { Request, Response } from "express";
import { logger } from "../lib/logger.js";
import { dbMultiSelect, dbSelect } from "../lib/database/core.js";
import { getPasswordHashes, parseAuthHeader } from "../lib/authorization.js";
import { setAuthCookie } from "../lib/frontend.js";
import { hextoNpub } from "../lib/nostr/NIP19.js";
import { getLightningAddress, isLightningAddress } from "../lib/lightning.js";
import { getClientInfo, isIpAllowed } from "../lib/security/ips.js";
import { getConfig, getModules, isModuleEnabled } from "../lib/config/core.js";
import { getFileUrl, getMimeType } from "../lib/media.js";
import { formatAccountNumber, getSpendableBalance, getUnpaidInvoices } from "../lib/payments/core.js";
import { areDepositsOpen, createDeposit, maxBalance } from "../lib/payments/deposit.js";
import { AccountAddress, AccountFile, AccountKind, AccountStats, AccountSummary } from "../interfaces/account.js";
import { countKeyEvents } from "../lib/relay/webevents.js";
import { fileSearch, KINDS } from "../lib/filesearch.js";
import { changeFileTags, cleanTags, tagsOfAccount, tagsOfFiles } from "../lib/filetags.js";
import { deleteOwnFile, setOwnFileVisibility } from "./media.js";
import { canInvite, createInvite, getInvites } from "../lib/invitations.js";
import { addressOffers } from "../lib/offers.js";
import { offerText } from "../lib/frontend/offers.js";
import { getQuota, getUsedBytes, payStorageFromBalance } from "../lib/quota.js";
import { ACCOUNT_VIEWS, AccountView, Range, RANGES, accountFormat, accountNav, chartTop, dayKey, fillKinds, rangeStarts, readRange, storageCover, storageMeter, uploadsByRange } from "../lib/frontend/account.js";
import { PENDING_PAYMENT } from "../lib/payments/ledger.js";
import { HEX64 } from "../interfaces/nostr.js";

/**
 * The signed-in account: /account (what to put in the apps, storage, balance,
 * the last files), /account/files (the file manager), /account/stats,
 * /account/addresses (with Lightning) and /account/profile (the Nostr
 * profile), plus the JSON they call. Everything is scoped to the signed-in key; nothing here reads
 * another account.
 */

// The page sizes the file manager offers, and its cap.
const FILES_PAGE = 60;
const FILES_MAX = 100;
const BULK_MAX = 100;

/**
 * What the server holds for a key: its addresses on every domain (the one
 * being visited first), where its Lightning payments go, the space its files
 * take and its balance. Shared by the page and GET /api/v2/account.
 */
const accountSummary = async (pubkey: string, host: string): Promise<AccountSummary> => {

	const payments = isModuleEnabled("payments", host);
	const rows = await dbMultiSelect(["id", "username", "domain", "active", "date", "pendingotc", "comments", "(SELECT satoshi FROM transactions WHERE transactions.id = registered.transactionid AND paid = 0) AS unpaid"], "registered", "hex = ?", [pubkey], false);
	const addresses: AccountAddress[] = [];
	for (const row of rows) {
		addresses.push({
			id: Number(row.id),
			username: String(row.username),
			domain: String(row.domain),
			active: Number(row.active) == 1,
			unpaid: Number(row.active) != 1 && Number(row.pendingotc) != 1 && row.comments == PENDING_PAYMENT ? Number(row.unpaid) || 0 : 0,
			registered: row.date ? Math.floor(new Date(row.date).getTime() / 1000) : 0,
			balance: payments ? await getSpendableBalance(host, formatAccountNumber(Number(row.id))) : 0,
			current: String(row.domain) == host,
		});
	}
	addresses.sort((a, b) => Number(b.current) - Number(a.current) || a.domain.localeCompare(b.domain) || a.username.localeCompare(b.username));

	const files = Number(await dbSelect("SELECT COUNT(*) AS count FROM mediafiles WHERE pubkey = ? AND active = '1'", "count", [pubkey])) || 0;
	const bytes = await getUsedBytes(pubkey);
	const quota = await getQuota(pubkey);
	// Older installs hold a placeholder there: nothing is forwarded to it.
	const redirect = await getLightningAddress(pubkey);

	return {
		pubkey,
		npub: await hextoNpub(pubkey),
		addresses,
		lightning: { enabled: isModuleEnabled("lightning", host), redirect: isLightningAddress(redirect) ? redirect : "" },
		// The page shows the meter and the notices from the quota, null when quotas are off.
		storage: { bytes, files, quota: quota ? { free: quota.free, extra: quota.extra, paidUntil: quota.paidUntil, pricePerGbMonth: quota.pricePerGbMonth, due: quota.due, offers: quota.offers } : null },
		balance: addresses.reduce((sum, address) => sum + address.balance, 0),
		payments,
		maxBalance: maxBalance(),
		capabilities: { deposit: areDepositsOpen(host) && addresses.some(address => address.active), payWithBalance: payments && !!quota },
	};
};

// How the key's files split by kind.
const accountKinds = async (pubkey: string): Promise<AccountKind[]> => {
	const rows = await dbMultiSelect(
		[`CASE WHEN ${KINDS.image} THEN 'image' WHEN ${KINDS.video} THEN 'video' WHEN ${KINDS.audio} THEN 'audio' ELSE 'other' END AS kind`, "COUNT(*) AS files", "COALESCE(SUM(filesize), 0) AS bytes"],
		"mediafiles", "pubkey = ? AND active = '1' GROUP BY kind", [pubkey], false);
	return fillKinds(rows.map(row => ({ kind: String(row.kind), files: Number(row.files), bytes: Number(row.bytes) })));
};

// A few of the key's own files, ready for the shared viewer.
const accountFiles = async (pubkey: string, host: string, order: string, limit: number, servedHashes: string[] = []): Promise<(AccountFile & { served: string })[]> => {
	const only = servedHashes.length ? `AND hash IN (${servedHashes.map(() => "?").join(", ")}) ` : "";
	const rows = await dbMultiSelect(
		["id", "filename", "mimetype", "original_hash", "hash", "filesize", "dimensions", "date", "visibility"],
		"mediafiles", `pubkey = ? AND active = '1' AND original_hash IS NOT NULL ${only}ORDER BY ${order} LIMIT ${limit}`, [pubkey, ...servedHashes], false);
	const tags = await tagsOfFiles(rows.map(row => Number(row.id)));
	return rows.map(row => ({
		url: getFileUrl(String(row.filename), undefined, host),
		filename: String(row.filename),
		mimetype: String(row.mimetype || ""),
		ext: String(row.filename).split(".").pop()?.toLowerCase() || "",
		hash: String(row.original_hash),
		served: String(row.hash || ""),
		dimensions: String(row.dimensions || ""),
		pubkey,
		filesize: Number(row.filesize) || 0,
		created: row.date ? Math.floor(new Date(row.date).getTime() / 1000) : 0,
		hidden: Number(row.visibility) != 1,
		tags: tags.get(Number(row.id)) || [],
	}));
};

// Counting reads every event of the key, tens of thousands for some: kept ten minutes.
const EVENTS_CACHE_MS = 10 * 60 * 1000;
const eventsCache = new Map<string, { at: number; value: NonNullable<AccountStats["events"]> }>();
const accountEvents = async (pubkey: string): Promise<NonNullable<AccountStats["events"]>> => {
	const hit = eventsCache.get(pubkey);
	if (hit && Date.now() - hit.at < EVENTS_CACHE_MS) return hit.value;
	const rows = await countKeyEvents(pubkey);
	const of = (...kinds: number[]): number => rows.filter(row => kinds.includes(row.kind)).reduce((sum, row) => sum + row.total, 0);
	const total = rows.reduce((sum, row) => sum + row.total, 0);
	const [notes, reactions, reposts] = [of(1), of(7), of(6, 16)];
	const value = { notes, reactions, reposts, other: total - notes - reactions - reposts, total };
	if (eventsCache.size > 1000) eventsCache.clear();
	eventsCache.set(pubkey, { at: Date.now(), value });
	return value;
};

// Downloads of the key's files in a period: the bars and the files most asked for.
// A file others uploaded too counts for each of them. The counts are kept ten minutes, like
// the events; the files are read each time, one may have been hidden or deleted.
type Downloads = Pick<AccountStats, "downloads" | "mostDownloaded" | "downloadsSince">;
type DownloadCounts = Omit<Downloads, "mostDownloaded"> & { top: { hash: string; total: number }[] };
const downloadsCache = new Map<string, { at: number; value: DownloadCounts }>();
const withFiles = async (pubkey: string, host: string, { top, ...counts }: DownloadCounts): Promise<Downloads> => {
	const files = top.length ? await accountFiles(pubkey, host, "id DESC", 50, top.map(row => row.hash)) : [];
	return { ...counts, mostDownloaded: top.flatMap(row => {
		const file = files.find(f => f.served == row.hash);
		return file ? [{ ...file, downloads: row.total }] : [];
	}) };
};
const accountDownloads = async (pubkey: string, host: string, range: Range, now: Date): Promise<Downloads> => {
	const key = `${pubkey} ${range}`;
	const hit = downloadsCache.get(key);
	if (hit && Date.now() - hit.at < EVENTS_CACHE_MS) return withFiles(pubkey, host, hit.value);
	const from = "(SELECT DISTINCT UNHEX(hash) AS hash FROM mediafiles WHERE pubkey = ? AND active = '1' AND hash IS NOT NULL) f JOIN mediadownloads d ON d.hash = f.hash";
	const values = [pubkey, dayKey(rangeStarts(range, now)[0])];
	const [days, top, first] = await Promise.all([
		dbMultiSelect(["DATE_FORMAT(d.day, '%Y-%m-%d') AS on_day", "SUM(d.downloads) AS total"], from, "d.day >= ? GROUP BY on_day", values, false),
		dbMultiSelect(["LOWER(HEX(d.hash)) AS hash", "SUM(d.downloads) AS total"], from, "d.day >= ? GROUP BY d.hash ORDER BY total DESC LIMIT 5", values, false),
		dbMultiSelect(["DATE_FORMAT(MIN(day), '%Y-%m-%d') AS since"], "mediadownloads", "1 = 1", [], true),
	]);
	const value: DownloadCounts = {
		downloads: uploadsByRange(days.map(row => ({ day: String(row.on_day), files: Number(row.total), bytes: 0 })), range, now),
		top: top.map(row => ({ hash: String(row.hash), total: Number(row.total) })),
		downloadsSince: String(first[0]?.since || ""),
	};
	if (downloadsCache.size > 1000) downloadsCache.clear();
	downloadsCache.set(key, { at: Date.now(), value });
	return withFiles(pubkey, host, value);
};

const accountStats = async (pubkey: string, host: string, range: Range): Promise<AccountStats> => {
	const now = new Date();
	const stats: AccountStats = { uploads: [], largest: [], downloads: [], mostDownloaded: [], downloadsSince: "", events: null };
	if (isModuleEnabled("media", host)) {
		const rows = await dbMultiSelect(
			["DATE_FORMAT(date, '%Y-%m-%d') AS day", "COUNT(*) AS files", "COALESCE(SUM(filesize), 0) AS bytes"],
			"mediafiles", "pubkey = ? AND active = '1' AND date >= ? GROUP BY day", [pubkey, dayKey(rangeStarts(range, now)[0])], false);
		stats.uploads = uploadsByRange(rows.map(row => ({ day: String(row.day), files: Number(row.files), bytes: Number(row.bytes) })), range, now);
		stats.largest = await accountFiles(pubkey, host, "filesize DESC, id DESC", 5);
		Object.assign(stats, await accountDownloads(pubkey, host, range, now));
	}
	if (isModuleEnabled("relay", host)) {
		stats.events = await accountEvents(pubkey);
	}
	return stats;
};

/** What the home says of the last 30 days: the figures of Statistics, added up. */
const accountMonth = async (pubkey: string, host: string): Promise<{ uploads: number; bytes: number; downloads: number; days: number[] }> => {
	const now = new Date();
	const [[added], asked] = await Promise.all([
		dbMultiSelect(["COUNT(*) AS files", "COALESCE(SUM(filesize), 0) AS bytes"], "mediafiles", "pubkey = ? AND active = '1' AND date >= ?", [pubkey, dayKey(rangeStarts("30d", now)[0])], false),
		accountDownloads(pubkey, host, "30d", now),
	]);
	return {
		uploads: Number(added?.files) || 0,
		bytes: Number(added?.bytes) || 0,
		downloads: asked.downloads.reduce((sum, bar) => sum + bar.files, 0),
		days: asked.downloads.map(bar => bar.files),
	};
};

// The register page with the code already in it.
const inviteLink = (domain: string, code: string): string =>
	`https://${domain}/register?domain=${encodeURIComponent(domain)}&invite=${encodeURIComponent(code)}`;

/**
 * Renders a page of the account area for the signed-in key. Signed out, it
 * sends the visitor to the login page, which brings them back here.
 */
const loadAccountPage = async (req: Request, res: Response, view: AccountView): Promise<Response | void> => {

	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`loadAccountPage - Attempt to access ${req.path} with unauthorized IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}
	if (!isModuleEnabled("frontend", req.hostname)) {
		logger.info(`loadAccountPage - Attempt to access a non-active module: frontend | IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	const pubkey = String(req.session.identifier || "");
	if (!HEX64.test(pubkey)) return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);

	const siteName = getConfig(req.hostname, ["appearance", "siteName"]) || getConfig(req.hostname, ["server", "host"]);
	res.locals.activeModules = getModules(req.hostname, true);
	res.locals.version = getConfig(req.hostname, ["version"]);
	res.locals.serverHost = getConfig(req.hostname, ["server", "host"]);
	if (getConfig(null, ["environment"]) == "development") res.locals.serverRelay = `ws://${req.get("host")}/relay`;
	res.locals.siteName = siteName;
	res.locals.title = `${ACCOUNT_VIEWS.find(v => v.key == view)?.title} — ${siteName}`;
	res.locals.description = "Your addresses, files and balance on this server.";
	res.locals.noindex = true;
	res.locals.account = await accountSummary(pubkey, req.hostname);
	res.locals.accountNav = accountNav(view, [...res.locals.activeModules.map((mod: { name: string }) => mod.name), ...(res.locals.account.addresses.some(canInvite) ? ["invites"] : [])]);
	res.locals.meter = storageMeter(res.locals.account.storage);
	res.locals.fmt = accountFormat;

	const media = isModuleEnabled("media", req.hostname);
	// This server as the apps know it.
	res.locals.connect = {
		blossom: media ? `https://${getConfig(req.hostname, ["media", "useCDNPrefix"]) ? "cdn." : ""}${req.hostname}` : "",
		relay: isModuleEnabled("relay", req.hostname) ? String(getConfig(req.hostname, ["relay", "url"]) || "").trim() || `wss://relay.${req.hostname}` : "",
	};
	if (view == "overview") {
		res.locals.offer = { relay: getConfig(req.hostname, ["register", "offerRelay"]) !== false, files: getConfig(req.hostname, ["register", "offerFiles"]) !== false };
		res.locals.cover = storageCover(res.locals.account.storage, res.locals.account.balance);
		res.locals.kinds = media ? await accountKinds(pubkey) : [];
		res.locals.month = media ? await accountMonth(pubkey, req.hostname) : null;
		res.locals.latest = media ? await accountFiles(pubkey, req.hostname, "date DESC, id DESC", 24) : [];
	}
	if (view == "addresses") {
		const mine: AccountAddress[] = res.locals.account.addresses;
		res.locals.offerName = (mine.find(a => a.active) || mine[0])?.username.toLowerCase() || "";
		res.locals.offers = mine.length ? await addressOffers(res.locals.offerName, mine.map(a => a.domain)) : [];
		res.locals.offerText = offerText;
		res.locals.hasPassword = (await getPasswordHashes(pubkey)).length > 0;
		res.locals.minPassword = Number(getConfig(req.hostname, ["register", "minPasswordLength"])) || 0;
	}
	if (view == "invites") {
		if (!res.locals.account.addresses.some(canInvite)) return res.redirect("/account");
		res.locals.invites = await getInvites(res.locals.account.addresses);
		res.locals.inviteLink = inviteLink;
	}
	if (view == "stats") {
		const range = readRange(req.query.range);
		const stats = await accountStats(pubkey, req.hostname, range);
		res.locals.kinds = media ? await accountKinds(pubkey) : [];
		res.locals.stats = stats;
		res.locals.range = range;
		res.locals.rangeStart = dayKey(rangeStarts(range, new Date())[0]);
		res.locals.ranges = RANGES;
		res.locals.topOf = (bars: { files: number }[]): number => chartTop(Math.max(0, ...bars.map(bar => bar.files)));
		// Cloudflare in front answers part of the downloads without asking us.
		res.locals.behindCdn = !!req.headers["cf-ray"];
	}

	setAuthCookie(res, req.cookies.authkey);
	return res.render(view == "overview" ? "account.ejs" : `account-${view}.ejs`, { request: req });
};

/** GET /api/v2/account/offers?name= : that name on the domains where the key has no address yet. */
const getAccountOffers = async (req: Request, res: Response): Promise<Response> => {
	const pubkey = await accountKey(req, res, "getAccountOffers");
	if (!pubkey) return res;
	const owned = await dbMultiSelect(["domain"], "registered", "hex = ?", [pubkey], false);
	return res.status(200).send({ status: "success", offers: await addressOffers(String(req.query.name || "").toLowerCase().slice(0, 64), owned.map(row => String(row.domain))) });
};

// The signed-in key from the auth cookie (or a NIP-98 header), or null after answering 401.
const accountKey = async (req: Request, res: Response, endpoint: string): Promise<string | null> => {
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		res.status(403).send({"status": "error", "message": reqInfo.comments});
		return null;
	}
	if (!isModuleEnabled("frontend", req.hostname)) {
		res.status(403).send({"status": "error", "message": "Module is not enabled"});
		return null;
	}
	const header = await parseAuthHeader(req, endpoint, false, true, true, true);
	if (header.status != "success") {
		res.status(401).send({"status": "error", "message": header.message});
		return null;
	}
	setAuthCookie(res, header.authkey);
	res.locals.reqInfo = reqInfo;
	return header.pubkey;
};

// GET /api/v2/account
const getAccount = async (req: Request, res: Response): Promise<Response> => {
	const pubkey = await accountKey(req, res, "account");
	if (!pubkey) return res;
	return res.status(200).send({ status: "success", ...(await accountSummary(pubkey, req.hostname)) });
};

/**
 * GET /api/v2/account/files?q=&type=&tag=&from=&to=&min=&max=&shape=&is=&sort=date|oldest|size|smallest&page=0&limit=60
 * What each filter takes is in lib/filesearch.ts.
 * The signed-in key's active files, with what the owner needs to manage them:
 * size, type, dimensions, date, whether they hid it, whether it waits for
 * review, whether it is marked sensitive and whether it is unpaid.
 */
const getAccountFiles = async (req: Request, res: Response): Promise<Response> => {
	const pubkey = await accountKey(req, res, "accountFiles");
	if (!pubkey) return res;

	const page = Math.max(0, Math.floor(Number(req.query.page) || 0));
	const limit = Math.min(FILES_MAX, Math.max(1, Math.floor(Number(req.query.limit) || FILES_PAGE)));

	const search = fileSearch(pubkey, req.query);
	const [count] = await dbMultiSelect(["COUNT(*) AS files"], "mediafiles", search.where, search.params, false);
	const total = Number(count?.files) || 0;
	const rows = await dbMultiSelect(
		["id", "filename", "mimetype", "original_hash", "filesize", "dimensions", "date", "blurhash", "transactionid", "visibility", "nsfw", "held", "checked"],
		"mediafiles",
		`${search.where} ORDER BY ${search.order} LIMIT ? OFFSET ?`,
		[...search.params, limit, page * limit],
		false
	);
	const tags = await tagsOfFiles(rows.map(row => Number(row.id)));

	const unpaid = await getUnpaidInvoices(req.hostname, rows.map(row => row.transactionid));
	const files = [];
	for (const row of rows) {
		const size = Number(row.filesize) || 0;
		const invoice = unpaid.get(Number(row.transactionid));
		files.push({
			id: Number(row.id),
			sha256: String(row.original_hash),
			url: getFileUrl(String(row.filename), undefined, req.hostname),
			type: row.mimetype || await getMimeType(String(row.filename).split(".").pop() || "") || "",
			size,
			dim: String(row.dimensions || ""),
			uploaded: row.date ? Math.floor(new Date(row.date).getTime() / 1000) : 0,
			blurhash: String(row.blurhash || ""),
			visibility: Number(row.visibility) == 1 ? 1 : 0,
			review: Number(row.held) == 1 || Number(row.checked) != 1,
			nsfw: Number(row.nsfw) == 1,
			unpaid: !!invoice,
			// Expired: opening the file makes a new one.
			payment_request: invoice && !invoice.expired ? invoice.paymentRequest : "",
			tags: tags.get(Number(row.id)) || [],
		});
	}

	return res.status(200).send({ status: "success", total, page, limit, sort: search.sort, files });
};

/** GET /account/tags: the tags and the formats among the signed-in key's files, with how many have each. */
const getAccountTags = async (req: Request, res: Response): Promise<Response> => {
	const pubkey = await accountKey(req, res, "accountFiles");
	if (!pubkey) return res;
	const [tags, formats] = await Promise.all([
		tagsOfAccount(pubkey),
		dbMultiSelect(["SUBSTRING_INDEX(mimetype, '/', -1) AS format", "COUNT(*) AS files"], "mediafiles",
			"pubkey = ? AND active = '1' AND original_hash IS NOT NULL AND mimetype LIKE '%/%' GROUP BY format ORDER BY files DESC LIMIT 30", [pubkey], false),
	]);
	return res.status(200).send({ status: "success", tags, formats: formats.map(row => ({ format: String(row.format).toLowerCase(), files: Number(row.files) || 0 })) });
};

/**
 * POST /api/v2/account/files { action: "hide" | "show" | "delete", ids: [sha256 | id] }
 * The same as hiding, showing or deleting each file on its own (same audit
 * rows, same cache), for up to 100 files at once. Answers which ones failed.
 */
const updateAccountFiles = async (req: Request, res: Response): Promise<Response> => {
	const pubkey = await accountKey(req, res, "accountFiles");
	if (!pubkey) return res;

	const action = String(req.body?.action || "");
	const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.map((id: unknown) => String(id)).filter((id: string) => /^([a-f0-9]{64}|\d{1,12})$/.test(id)) : [];
	if (!["hide", "show", "delete", "tag", "untag"].includes(action)) return res.status(400).send({ status: "error", message: "Unknown action" });
	if (ids.length == 0) return res.status(400).send({ status: "error", message: "No files selected" });
	if (ids.length > BULK_MAX) return res.status(400).send({ status: "error", message: `At most ${BULK_MAX} files at once` });

	const ip = getClientInfo(req).ip;
	if (action == "tag" || action == "untag") {
		const tags = cleanTags(req.body?.tags);
		if (tags.length == 0) return res.status(400).send({ status: "error", message: "No tags given" });
		const result = await changeFileTags(pubkey, [...new Set(ids)], tags, action == "tag");
		return res.status(result.failed.length && !result.done.length ? 404 : 200).send({ status: result.failed.length ? (result.done.length ? "partial" : "error") : "success", ...result, tags });
	}
	const done: string[] = [];
	const failed: { id: string; message: string }[] = [];
	for (const id of [...new Set(ids)]) {
		const result = action == "delete"
			? await deleteOwnFile(pubkey, id, req.hostname, ip)
			: await setOwnFileVisibility(pubkey, id, action == "show" ? "1" : "0", req.hostname, ip);
		if (result.status == "success") done.push(id);
		else failed.push({ id, message: result.message });
	}

	logger.info(`updateAccountFiles - ${action} ${done.length} done, ${failed.length} failed | ${pubkey}`, "|", ip);
	return res.status(failed.length && !done.length ? 404 : 200).send({ status: failed.length ? (done.length ? "partial" : "error") : "success", done, failed });
};

/**
 * POST /api/v2/account/storage/pay { amount }
 * Pays the extra storage the key needs from its balance. `amount` is the due the
 * page showed, so a stale page can't pay a different sum.
 */
const payAccountStorage = async (req: Request, res: Response): Promise<Response> => {
	const pubkey = await accountKey(req, res, "accountStorage");
	if (!pubkey) return res;

	const result = await payStorageFromBalance(pubkey, req.hostname, Number(req.body?.amount), req.body?.gb === undefined ? undefined : Number(req.body.gb));
	logger.info(`payAccountStorage - ${result.code} ${result.message} | ${pubkey}`, "|", getClientInfo(req).ip);
	return res.status(result.code).send({ status: result.status, message: result.message });
};

/**
 * POST /api/v2/account/deposit { amount } or { cover }
 * A Lightning invoice that adds `amount` sats to the balance, or what the balance
 * lacks to reach `cover` (no invoice when it already does). Not refundable.
 */
const depositToAccount = async (req: Request, res: Response): Promise<Response> => {
	const pubkey = await accountKey(req, res, "accountDeposit");
	if (!pubkey) return res;

	const cover = req.body?.cover !== undefined;
	const deposit = await createDeposit(req.hostname, pubkey, Number(cover ? req.body.cover : req.body?.amount), cover);
	logger.info(`depositToAccount - ${deposit.code} ${deposit.message} | ${pubkey}`, "|", getClientInfo(req).ip);
	if (deposit.code == 503) res.setHeader("Retry-After", "60");
	return res.status(deposit.code).send({ status: deposit.code == 200 ? "success" : "error", message: deposit.message, amount: deposit.amount,
		payment_request: deposit.paymentRequest, payment_hash: deposit.paymentHash, expires_at: deposit.expiresAt });
};

/**
 * POST /api/v2/account/invites: makes an invite for one of the person's addresses.
 * Body: { address: the id of the address }.
 */
const createAccountInvite = async (req: Request, res: Response): Promise<Response | void> => {
	const pubkey = await accountKey(req, res, "createAccountInvite");
	if (pubkey == null) return;
	const id = Number(req.body?.address);
	const [row] = Number.isInteger(id) ? await dbMultiSelect(["id", "username", "domain", "active"], "registered", "id = ? AND hex = ?", [id, pubkey], true) : [];
	if (!row) return res.status(404).send({"status": "error", "message": "That address is not yours"});
	const made = await createInvite({ id: Number(row.id), username: String(row.username), domain: String(row.domain), active: Number(row.active) == 1 });
	if (made == null) return res.status(500).send({"status": "error", "message": "The invite could not be saved, try again"});
	if (made == "none") return res.status(409).send({"status": "error", "message": "You have no invites left"});
	logger.info(`createAccountInvite - ${pubkey} | ${getClientInfo(req).ip}`);
	return res.status(200).send({"status": "success", "message": "Invite ready", "code": made.code, "link": inviteLink(String(row.domain), made.code)});
};

export { getAccountOffers, createAccountInvite, accountKey, accountSummary, loadAccountPage, getAccount, getAccountFiles, getAccountTags, updateAccountFiles, payAccountStorage, depositToAccount };
