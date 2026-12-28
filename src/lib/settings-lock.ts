import type { NextFunction, Request, Response } from "express";
import { getConfig } from "./config/core.js";
import { moduleDataKeys } from "../interfaces/admin.js";

/**
 * The settings are a mode of their own: being signed in as an admin is not
 * enough, the key confirms it is there. It lasts while the settings are used.
 */

const OPEN_MS = 30 * 60 * 1000;
// For what is worth more than a setting: confirmed this moment, not some time today.
const JUST_MS = 5 * 60 * 1000;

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
	req.session.settingsOpen = { key: req.session.identifier, until: now + OPEN_MS, at: now };
};

/**
 * Changing the password of an account asks apart: having the settings open doesn't
 * count, and this doesn't open them. Auto-login is no excuse, or any visitor could set one.
 */
const openPassword = (req: Request, now: number = Date.now()): void => {
	req.session.passwordOpen = { key: req.session.identifier, until: now + JUST_MS };
};

const isPasswordOpen = (req: Request, now: number = Date.now()): boolean => {
	const who = req.session?.identifier;
	const open = req.session?.passwordOpen;
	return !!who && !!open && open.key == who && open.until > now;
};

/** It is good for one change. */
const closePassword = (req: Request): void => { delete req.session.passwordOpen; };

/** What the settings page writes needs them open. A request signed by itself (NIP-98) proves the key already. */
const needSettingsOpen = (req: Request, res: Response, next: NextFunction): void => {
	const signed = !req.cookies?.authkey && req.headers.authorization !== undefined;
	if (signed || isSettingsOpen(req)) return next();
	res.status(403).send({ status: "error", message: "Confirm it's you to change the settings", confirm: true });
};

/**
 * What puts code in the server needs the key there and then. With auto-login
 * anybody who reaches the page is an admin, so there it is not possible.
 */
const needJustConfirmed = (req: Request, res: Response, next: NextFunction): void => {
	if (getConfig(null, ["autoLogin"]) == true) {
		res.status(403).send({ status: "error", message: "Not with auto-login on, anybody could do it. Turn it off, or put the file in the plugins folder yourself" });
		return;
	}
	const signed = !req.cookies?.authkey && req.headers.authorization !== undefined;
	const now = Date.now();
	if (signed || (isSettingsOpen(req, now) && now - (req.session.settingsOpen?.at || 0) < JUST_MS)) return next();
	res.status(403).send({ status: "error", message: "Confirm it's you to add code to the server", confirm: true });
};

// What makes an administrator, or lets somebody sign in as one.
const ACCOUNT_FIELDS = ["allowed", "hex", "pubkey", "password"];

/**
 * The tables of the dashboard share an endpoint with the switch of a plugin, and with who is an
 * admin: those two ask for the key, or a session left open would be enough to stay in for good.
 */
const needSettingsOpenForSome = (req: Request, res: Response, next: NextFunction): void => {
	const table = typeof req.body?.table == "string" ? req.body.table : "";
	if (Object.prototype.hasOwnProperty.call(moduleDataKeys, table) && moduleDataKeys[table] == "plugins") return needSettingsOpen(req, res, next);
	if (table == "registeredData") {
		const row = req.body.row && typeof req.body.row == "object" ? req.body.row : null;
		// A new account always has its key: it only matters with rights or a password.
		const touches = row ? ![undefined, null, "", 0, "0", false].includes(row.allowed) || !!row.password : ACCOUNT_FIELDS.includes(String(req.body.field));
		if (touches) return needSettingsOpen(req, res, next);
	}
	next();
};

export { closePassword, isPasswordOpen, isSettingsOpen, needSettingsOpen, needSettingsOpenForSome, needJustConfirmed, openPassword, openSettings };
