import { Request, Response } from "express";
import { logger } from "../lib/logger.js";
import { changePassword, endSessions, generateAuthToken, generateOTC, isPasswordOf, isPubkeyAllowed, isPubkeyValid, readAuthToken, verifyOTC } from "../lib/authorization.js";
import { getConfig, isModuleEnabled } from "../lib/config/core.js";
import { setAuthCookie } from "../lib/frontend.js";
import { isNIP98Valid } from "../lib/nostr/NIP98.js";
import { passwordProblem } from "../lib/password.js";
import { isIpAllowed } from "../lib/security/ips.js";
import { closePassword, isPasswordOpen, openPassword, openSettings } from "../lib/settings-lock.js";

/**
 * "Confirm it's you": being signed in is not enough for the settings, nor to
 * change the password of an account. Each one asks on its own, and what
 * confirms one doesn't open the other.
 */

// The key signed in, or null after answering. Only the session says who it is, never the body.
const signedIn = async (req: Request, res: Response, name: string, admin: boolean): Promise<{ who: string; ip: string } | null> => {
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.debug(`${name} - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		res.status(403).send({ status: "error", message: reqInfo.comments });
		return null;
	}
	if (!isModuleEnabled("frontend", req.hostname)) {
		logger.info(`${name} - Attempt to access a non-active module: frontend | IP:`, reqInfo.ip);
		res.status(403).send({ status: "error", message: "Module is not enabled" });
		return null;
	}
	const who = req.session.identifier;
	if (!who || !await isPubkeyValid(who, admin)) {
		res.status(401).send({ status: "error", message: "Unauthorized" });
		return null;
	}
	return { who, ip: reqInfo.ip };
};

/**
 * Makes the endpoint where the key signed in says it is there. With a signed event
 * (NIP-98 for this address), the one-time code sent to it ({ send: true }, then
 * { otc }), or its password.
 * @param name - For the log lines.
 * @param path - Its own address: a signature for another one is refused.
 * @param admin - Only for admins.
 * @param open - What it opens in the session.
 */
const confirmFor = (name: string, path: string, admin: boolean, open: (req: Request) => void) => async (req: Request, res: Response): Promise<Response> => {

	const session = await signedIn(req, res, name, admin);
	if (!session) return res;
	const { who, ip } = session;

	const body = req.body || {};
	if (body.send === true) {
		const sent = await generateOTC(req.hostname, who, ip);
		return sent ? res.status(200).send({ status: "success", message: "One-time code sent", relays: sent })
			: res.status(403).send({ status: "error", message: "The code could not be sent. Try again in a while" });
	}

	let problem = "";
	if (body.otc !== undefined) {
		if (await verifyOTC(body.otc, who, ip) != who) problem = "That code is not right, or it is an old one";
	} else if (body.password !== undefined) {
		if (!await isPasswordOf(who, body.password)) problem = "That is not your password";
	} else if (body.pubkey !== undefined && body.pubkey != who) {
		problem = "That is another key. Sign with the one you are signed in with";
	} else {
		const signed = await isNIP98Valid(body, req, admin, true, true);
		const url = signed.status == "success" ? body.tags.find((tag: string[]) => tag[0] == "u")?.[1] : "";
		if (signed.status != "success") problem = signed.message;
		// A signature made to sign in, or for anything else, doesn't count here.
		else if (!URL.canParse(String(url)) || new URL(String(url)).pathname != path) problem = "That signature is for something else";
	}

	if (problem != "") {
		logger.warn(`${name} - Not confirmed for ${who}: ${problem}`, "|", ip);
		return res.status(403).send({ status: "error", message: problem });
	}

	open(req);
	logger.info(`${name} - Confirmed by ${who}`, "|", ip);
	return res.status(200).send({ status: "success", message: "Confirmed" });
};

/** POST /settings/confirm: the settings open for a while. */
const confirmSettings = confirmFor("confirmSettings", "/settings/confirm", true, openSettings);

/** POST /api/v2/account/password/confirm: the password can be changed once. */
const confirmPassword = confirmFor("confirmPassword", "/api/v2/account/password/confirm", false, openPassword);

// Everybody else signed in with this key is out: this browser gets a new token and goes on.
const stayHere = async (res: Response, who: string, keep: boolean): Promise<void> => setAuthCookie(res, generateAuthToken(who, await isPubkeyAllowed(who), keep));
const isKept = async (req: Request): Promise<boolean> => (await readAuthToken(String(req.cookies?.authkey || "")))?.keep == true;

/**
 * POST /api/v2/account/signout
 * Signs the key out of every browser but this one.
 */
const signOutOthers = async (req: Request, res: Response): Promise<Response> => {

	const session = await signedIn(req, res, "signOutOthers", false);
	if (!session) return res;

	const keep = await isKept(req);
	if (!await endSessions(session.who)) return res.status(500).send({ status: "error", message: "It could not be done, try again" });
	await stayHere(res, session.who, keep);
	logger.info(`signOutOthers - ${session.who} signed out of the other browsers`, "|", session.ip);
	return res.status(200).send({ status: "success", message: "The other browsers are signed out" });
};

/**
 * POST /api/v2/account/password { password } or { remove: true }
 * Sets, changes or removes the password the signed-in key uses on this site.
 */
const updatePassword = async (req: Request, res: Response): Promise<Response> => {

	const session = await signedIn(req, res, "updatePassword", false);
	if (!session) return res;
	const { who, ip } = session;

	const remove = req.body?.remove === true;
	const password = remove ? "" : req.body?.password;
	const problem = remove ? "" : passwordProblem(password, Number(getConfig(req.hostname, ["register", "minPasswordLength"])) || 0);
	if (problem != "") return res.status(422).send({ status: "error", message: problem });

	if (!isPasswordOpen(req)) return res.status(403).send({ status: "error", message: `Confirm it's you to ${remove ? "remove" : "save"} the password`, confirm: true });

	const keep = await isKept(req);
	if (!await changePassword(who, password)) {
		logger.error(`updatePassword - The password of ${who} could not be ${remove ? "removed" : "saved"}`, "|", ip);
		return res.status(500).send({ status: "error", message: "It could not be saved, try again" });
	}
	closePassword(req);
	await stayHere(res, who, keep);
	logger.info(`updatePassword - Password ${remove ? "removed" : "saved"} for ${who}`, "|", ip);
	return res.status(200).send({ status: "success", message: remove ? "Password removed" : "Password saved" });
};

export { confirmPassword, confirmSettings, signOutOthers, updatePassword };
