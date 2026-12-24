import { Request, Response } from "express";
import { logger } from "../lib/logger.js";
import { dbMultiSelect, dbSelect } from "../lib/database/core.js";
import { parseAuthHeader } from "../lib/authorization.js";
import { setAuthCookie } from "../lib/frontend.js";
import { hextoNpub } from "../lib/nostr/NIP19.js";
import { getLightningAddress, isLightningAddress } from "../lib/lightning.js";
import { getClientInfo, isIpAllowed } from "../lib/security/ips.js";
import { getConfig, getModules, isModuleEnabled } from "../lib/config/core.js";
import { getFileUrl, getMimeType } from "../lib/media.js";
import { checkTransaction, formatAccountNumber, getBalance } from "../lib/payments/core.js";
import { Transaction } from "../interfaces/payments.js";
import { AccountAddress, AccountSummary } from "../interfaces/account.js";
import { deleteOwnFile, setOwnFileVisibility } from "./media.js";
import { getQuota, getUsedBytes, payStorageFromBalance } from "../lib/quota.js";

/**
 * The signed-in account: /account (addresses, Lightning, storage, balance and
 * the Nostr profile) and /account/files (the file manager), plus the JSON
 * they call. Everything is scoped to the signed-in key; nothing here reads
 * another account.
 */

// The page sizes the file manager offers, and its cap.
const FILES_PAGE = 60;
const FILES_MAX = 100;
const BULK_MAX = 100;
const FILE_TYPES: Record<string, string> = {
	image: "mimetype LIKE 'image/%'",
	video: "mimetype LIKE 'video/%'",
	audio: "mimetype LIKE 'audio/%'",
	other: "mimetype NOT LIKE 'image/%' AND mimetype NOT LIKE 'video/%' AND mimetype NOT LIKE 'audio/%'",
};

/**
 * What the server holds for a key: its addresses on every domain (the one
 * being visited first), where its Lightning payments go, the space its files
 * take and its balance. Shared by the page and GET /api/v2/account.
 */
const accountSummary = async (pubkey: string, host: string): Promise<AccountSummary> => {

	const payments = isModuleEnabled("payments", host);
	const rows = await dbMultiSelect(["id", "username", "domain", "active", "date"], "registered", "hex = ?", [pubkey], false);
	const addresses: AccountAddress[] = [];
	for (const row of rows) {
		addresses.push({
			id: Number(row.id),
			username: String(row.username),
			domain: String(row.domain),
			active: Number(row.active) == 1,
			registered: row.date ? Math.floor(new Date(row.date).getTime() / 1000) : 0,
			balance: payments ? await getBalance(host, formatAccountNumber(Number(row.id))) : 0,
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
		storage: { bytes, files, quota: quota ? { free: quota.free, extra: quota.extra, paidUntil: quota.paidUntil, pricePerGbMonth: quota.pricePerGbMonth, due: quota.due } : null },
		balance: addresses.reduce((sum, address) => sum + address.balance, 0),
		payments,
		// Deposits have no endpoint yet; the page hides them.
		capabilities: { deposit: false, payWithBalance: payments && !!quota },
	};
};

/**
 * Renders /account or /account/files for the signed-in key. Signed out, it
 * sends the visitor to the login page, which brings them back here.
 */
const loadAccountPage = async (req: Request, res: Response, view: "account" | "files"): Promise<Response | void> => {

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
	if (!/^[a-f0-9]{64}$/.test(pubkey)) return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);

	const siteName = getConfig(req.hostname, ["appearance", "siteName"]) || getConfig(req.hostname, ["server", "host"]);
	res.locals.activeModules = getModules(req.hostname, true);
	res.locals.version = getConfig(req.hostname, ["version"]);
	res.locals.serverHost = getConfig(req.hostname, ["server", "host"]);
	if (getConfig(null, ["environment"]) == "development") res.locals.serverRelay = `ws://${req.get("host")}/relay`;
	res.locals.siteName = siteName;
	res.locals.title = `${view == "files" ? "Your files" : "Your account"} — ${siteName}`;
	res.locals.description = "Your addresses, files and balance on this server.";
	res.locals.noindex = true;
	res.locals.account = await accountSummary(pubkey, req.hostname);

	setAuthCookie(res, req.cookies.authkey);
	return res.render(view == "files" ? "account-files.ejs" : "account.ejs", { request: req });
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
	const header = await parseAuthHeader(req, endpoint, false, true, true);
	if (header.status != "success") {
		res.status(401).send({"status": "error", "message": header.message});
		return null;
	}
	setAuthCookie(res, header.authkey);
	return header.pubkey;
};

// GET /api/v2/account
const getAccount = async (req: Request, res: Response): Promise<Response> => {
	const pubkey = await accountKey(req, res, "account");
	if (!pubkey) return res;
	return res.status(200).send({ status: "success", ...(await accountSummary(pubkey, req.hostname)) });
};

/**
 * GET /api/v2/account/files?sort=date|size&type=image|video|audio|other&page=0&limit=60
 * The signed-in key's active files, with what the owner needs to manage them:
 * size, type, dimensions, date, whether they hid it, whether it waits for
 * review, whether it is marked sensitive and whether it is unpaid.
 */
const getAccountFiles = async (req: Request, res: Response): Promise<Response> => {
	const pubkey = await accountKey(req, res, "accountFiles");
	if (!pubkey) return res;

	const sort = req.query.sort == "size" ? "size" : "date";
	const type = String(req.query.type || "");
	const page = Math.max(0, Math.floor(Number(req.query.page) || 0));
	const limit = Math.min(FILES_MAX, Math.max(1, Math.floor(Number(req.query.limit) || FILES_PAGE)));

	let where = "pubkey = ? AND active = '1' AND original_hash IS NOT NULL";
	if (FILE_TYPES[type]) where += ` AND ${FILE_TYPES[type]}`;
	const total = Number(await dbSelect(`SELECT COUNT(*) AS count FROM mediafiles WHERE ${where}`, "count", [pubkey])) || 0;
	const order = sort == "size" ? "filesize DESC, id DESC" : "date DESC, id DESC";
	const rows = await dbMultiSelect(
		["id", "filename", "mimetype", "original_hash", "filesize", "dimensions", "date", "blurhash", "transactionid", "visibility", "nsfw", "held", "checked"],
		"mediafiles",
		`${where} ORDER BY ${order} LIMIT ? OFFSET ?`,
		[pubkey, limit, page * limit],
		false
	);

	const payments = isModuleEnabled("payments", req.hostname);
	const files = [];
	for (const row of rows) {
		const size = Number(row.filesize) || 0;
		let paymentRequest = "";
		if (payments) {
			const transaction: Transaction = await checkTransaction(
				req.hostname, row.transactionid, row.id, "mediafiles", size, 0,
				getConfig(req.hostname, ["media", "maxMBfilesize"]) * 1024 * 1024,
				getConfig(req.hostname, ["payments", "satoshi", "mediaMaxSatoshi"]),
				pubkey
			);
			if (transaction.isPaid == false) paymentRequest = transaction.paymentRequest;
		}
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
			payment_request: paymentRequest,
		});
	}

	return res.status(200).send({ status: "success", total, page, limit, sort, type: FILE_TYPES[type] ? type : "", files });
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
	if (!["hide", "show", "delete"].includes(action)) return res.status(400).send({ status: "error", message: "Unknown action" });
	if (ids.length == 0) return res.status(400).send({ status: "error", message: "No files selected" });
	if (ids.length > BULK_MAX) return res.status(400).send({ status: "error", message: `At most ${BULK_MAX} files at once` });

	const ip = getClientInfo(req).ip;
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

	const result = await payStorageFromBalance(pubkey, req.hostname, Number(req.body?.amount));
	logger.info(`payAccountStorage - ${result.code} ${result.message} | ${pubkey}`, "|", getClientInfo(req).ip);
	return res.status(result.code).send({ status: result.status, message: result.message });
};

export { accountSummary, loadAccountPage, getAccount, getAccountFiles, updateAccountFiles, payAccountStorage };
