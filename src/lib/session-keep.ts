import { NextFunction, Request, Response } from "express";
import { isAuthkeyValid, isAuthTokenOld, isPubkeyAllowed, readAuthToken } from "./authorization.js";
import { setAuthCookie } from "./frontend.js";
import { logger } from "./logger.js";

/**
 * The session lives in memory and goes with a restart; the token of the authkey cookie doesn't.
 * This one is who says whether somebody is signed in, and the session follows it: it comes back
 * from it, and it ends with it.
 *
 * Only for pages and for what changes something. A picture never starts a session, and an answer
 * that a CDN can keep never carries a cookie.
 */
const followToken = async (req: Request, res: Response, next: NextFunction): Promise<void> => {

	const token = req.cookies?.authkey;
	const reads = req.method == "GET" || req.method == "HEAD";
	if (!req.session || (!token && !req.session.identifier) || (reads && !(req.headers.accept || "").includes("text/html"))) return next();

	try {
		const read = typeof token == "string" ? await readAuthToken(token) : null;
		if (!read) return forget(req, next);
		if (read.identifier == req.session.identifier && !isAuthTokenOld(read)) return next();

		const found = await isAuthkeyValid(token, false, true, true);
		if (found.status != "success") return forget(req, next);
		if (req.session.identifier != found.pubkey) {
			forget(req);
			req.session.identifier = found.pubkey;
			req.session.allowed = await isPubkeyAllowed(found.pubkey);
		}
		req.cookies.authkey = found.authkey;
		setAuthCookie(res, found.authkey);
	} catch (error) {
		logger.error(`followToken - ${error}`);
	}
	next();
};

const forget = (req: Request, next?: NextFunction): void => {
	const session = req.session as Partial<Request["session"]>;
	for (const what of ["identifier", "allowed", "metadata", "settingsOpen", "passwordOpen"] as const) delete session[what];
	next?.();
};

export { followToken };
