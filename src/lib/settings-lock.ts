import type { NextFunction, Request, Response } from "express";
import { getConfig } from "./config/core.js";
import { moduleDataKeys } from "../interfaces/admin.js";

/**
 * The settings are a mode of their own: being signed in as an admin is not
 * enough, the key confirms it is there. It lasts while the settings are used.
 */

const OPEN_MS = 30 * 60 * 1000;

/** Whether this session confirmed it lately, and by the key that is signed in now. */
const isSettingsOpen = (req: Request, now: number = Date.now()): boolean => {
	// With auto-login everybody is an admin and there is nobody to ask.
	if (getConfig(null, ["autoLogin"]) == true) return true;
	const who = req.session?.identifier;
	const open = req.session?.settingsOpen;
	if (!who || !open || open.key != who || open.until <= now) return false;
	open.until = now + OPEN_MS;
	return true;
};

const openSettings = (req: Request, now: number = Date.now()): void => {
	req.session.settingsOpen = { key: req.session.identifier, until: now + OPEN_MS };
};

/** What the settings page writes needs them open. A request signed by itself (NIP-98) proves the key already. */
const needSettingsOpen = (req: Request, res: Response, next: NextFunction): void => {
	const signed = !req.cookies?.authkey && req.headers.authorization !== undefined;
	if (signed || isSettingsOpen(req)) return next();
	res.status(403).send({ status: "error", message: "Confirm it's you to change the settings", confirm: true });
};

/** The tables of the dashboard and the switch of a plugin share an endpoint: only the second is a setting. */
const needSettingsOpenForPlugins = (req: Request, res: Response, next: NextFunction): void => {
	const table = typeof req.body?.table == "string" ? req.body.table : "";
	if (Object.prototype.hasOwnProperty.call(moduleDataKeys, table) && moduleDataKeys[table] == "plugins") return needSettingsOpen(req, res, next);
	next();
};

export { isSettingsOpen, needSettingsOpen, needSettingsOpenForPlugins, openSettings };
