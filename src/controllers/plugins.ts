import { Request, Response } from "express";
import { logger } from "../lib/logger.js";
import { initAllPlugins, listPlugins, testPlugin } from "../lib/plugins/core.js";
import { addPlugin, removePlugin } from "../lib/plugins/files.js";
import { parseAuthHeader } from "../lib/authorization.js";
import { setAuthCookie } from "../lib/frontend.js";
import { isIpAllowed } from "../lib/security/ips.js";
import type { PluginTestWith } from "../interfaces/plugins.js";
import { getTenants, isModuleEnabled } from "../lib/config/core.js";

// Who asks, when it is an admin from an allowed IP and the module is on. Otherwise the answer is sent and null comes back.
const adminOf = async (req: Request, res: Response, endpoint: string): Promise<{ ip: string; pubkey: string } | null> => {

	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.debug(`${endpoint} - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		res.status(403).send({"status": "error", "message": reqInfo.comments});
		return null;
	}

	if (!isModuleEnabled("plugins", req.hostname)) {
		logger.info(`${endpoint} - Attempt to access a non-active module: plugins | IP:`, reqInfo.ip);
		res.status(403).send({"status": "error", "message": "Module is not enabled"});
		return null;
	}

	const eventHeader = await parseAuthHeader(req, endpoint, true, true, true);
	if (eventHeader.status !== "success") {
		res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});
		return null;
	}
	setAuthCookie(res, eventHeader.authkey);

	return { ip: reqInfo.ip, pubkey: eventHeader.pubkey };
};

// The domain a request names, "" for the global settings. Null when the server doesn't have it.
const domainOf = (value: unknown): string | null => {
	if (value == undefined || value == "") return "";
	return typeof value == "string" && getTenants().some(tenant => tenant.domain == value) ? value : null;
};

const getPlugins = async (req: Request, res: Response): Promise<Response> => {

	const admin = await adminOf(req, res, "getPlugins");
	if (!admin) return res;

	const domain = domainOf(req.query.domain);
	if (domain == null) return res.status(400).send({"status": "error", "message": "This server doesn't have that domain"});

	const plugins = await listPlugins(domain);

	logger.info(`getPlugins - Response:`, plugins.map((p) => p.name).join(", "), "|", admin.ip);
	return res.status(200).send({"status": "success", "plugins": plugins});
}

const reloadPlugins = async (req: Request, res: Response): Promise<Response> => {

	const admin = await adminOf(req, res, "reloadPlugins");
	if (!admin) return res;

	logger.info(`reloadPlugins - Request from:`, admin.ip);

	const init = await initAllPlugins();
	if (!init) {
		return res.status(500).send({"status": "error", "message": "Error reloading plugins"});
	}

	logger.info(`reloadPlugins - Response: Plugins reloaded`, "|", admin.ip);
	return res.status(200).send({"status": "success", "message": "Plugins reloaded", "plugins": (await listPlugins("")).map((p) => p.name)});
}

// What the settings page asks to try it with. Whatever isn't what it should be is left out.
const testWithOf = (body: any): PluginTestWith & { settings?: { [key: string]: unknown } } => {
	const given = body?.with && typeof body.with == "object" ? body.with : {};
	const settings = body?.settings && typeof body.settings == "object" && !Array.isArray(body.settings) ? body.settings : undefined;
	return {
		stranger: given.stranger === true,
		...(typeof given.note == "string" ? { note: given.note.slice(0, 5000) } : {}),
		...(typeof given.mime == "string" && /^[a-z]+\/[a-z0-9.+-]{1,60}$/.test(given.mime) ? { mime: given.mime } : {}),
		...(Number.isFinite(given.size) && given.size >= 0 ? { size: Math.round(given.size) } : {}),
		...(typeof given.country == "string" && /^[A-Za-z]{2}$/.test(given.country) ? { country: given.country.toUpperCase() } : {}),
		...(settings ? { settings } : {}),
	};
};

const tryPlugin = async (req: Request, res: Response): Promise<Response> => {

	const admin = await adminOf(req, res, "tryPlugin");
	if (!admin) return res;

	const name = typeof req.body?.name == "string" ? req.body.name : "";
	const domain = domainOf(req.body?.domain);
	if (name == "" || domain == null) return res.status(400).send({"status": "error", "message": "Invalid parameters"});

	// With the settings it has in that domain. From the global ones, as on the host of this request.
	const results = await testPlugin(name, domain || req.hostname, { pubkey: admin.pubkey, ip: admin.ip }, testWithOf(req.body));
	if (!results) return res.status(404).send({"status": "error", "message": "That plugin is not there, or can't be loaded"});

	logger.info(`tryPlugin - ${name}: ${results.map((r) => `${r.hook} ${r.outcome}`).join(", ")}`, "|", admin.ip);
	return res.status(200).send({"status": "success", "results": results});
}

/** Puts a file of the owner in the plugins folder, switched off. The route asks to confirm who it is first. */
const uploadPlugin = async (req: Request, res: Response): Promise<Response> => {

	const admin = await adminOf(req, res, "uploadPlugin");
	if (!admin) return res;

	const { name, code, replace } = req.body || {};
	if (typeof name != "string" || typeof code != "string") return res.status(400).send({"status": "error", "message": "Invalid parameters"});

	const { status, ...answer } = await addPlugin(name.replace(/\.js$/i, ""), code, replace === true, admin.pubkey);
	logger.info(`uploadPlugin - ${answer.message}`, "|", admin.ip);
	return res.status(status).send({"status": status == 200 ? "success" : "error", ...answer});
}

const deletePlugin = async (req: Request, res: Response): Promise<Response> => {

	const admin = await adminOf(req, res, "deletePlugin");
	if (!admin) return res;

	const { status, ...answer } = await removePlugin(typeof req.body?.name == "string" ? req.body.name : "", admin.pubkey);
	logger.info(`deletePlugin - ${answer.message}`, "|", admin.ip);
	return res.status(status).send({"status": status == 200 ? "success" : "error", ...answer});
}

export { getPlugins, reloadPlugins, tryPlugin, uploadPlugin, deletePlugin };
