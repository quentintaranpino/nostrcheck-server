// https://github.com/hzrd149/blossom/blob/master/buds/01.md

import { NextFunction, Request, Response } from "express";

// Shared by the global CORS middleware and the Blossom preflight below.
const CORS_ALLOWED_HEADERS = "Authorization,Content-Type,X-Lightning,X-Lightning-Amount,X-Content-Length,X-Content-Type,X-Sha-256,X-Content-Transform,*";
const CORS_EXPOSED_HEADERS = "Allow,Authorization,Content-Type,Content-Length,Content-Range,Accept-Ranges,ETag,X-Lightning,X-Lightning-Amount,WWW-Authenticate,X-Reason,*";

interface BlossomRoute {
	path: RegExp;
	// Methods advertised in Allow and Access-Control-Allow-Methods.
	methods: string[];
	// Methods answered by a non-Blossom page on the same path. Not advertised, not refused.
	passthrough: string[];
}

// Feature discovery table (BUD-01). Only root paths: the spec serves every
// endpoint from the root of the domain.
const BLOSSOM_ROUTES: BlossomRoute[] = [
	{ path: /^\/[0-9a-fA-F]{64}(\.[a-zA-Z0-9._-]{1,15})?\/?$/, methods: ["GET", "HEAD", "PUT", "POST", "DELETE", "OPTIONS"], passthrough: [] },
	{ path: /^\/upload\/?$/, methods: ["PUT", "HEAD", "OPTIONS"], passthrough: [] },
	// GET /media is the CDN web page.
	{ path: /^\/media\/?$/, methods: ["PUT", "HEAD", "OPTIONS"], passthrough: ["GET"] },
	{ path: /^\/mirror\/?$/, methods: ["PUT", "OPTIONS"], passthrough: [] },
	{ path: /^\/list\/[0-9a-fA-F]{64}\/?$/, methods: ["GET", "OPTIONS"], passthrough: [] },
	{ path: /^\/report\/?$/, methods: ["PUT", "OPTIONS"], passthrough: [] },
];

/**
 * Returns the Blossom endpoint a request path belongs to.
 *
 * @param path - The request path, without query string.
 * @returns The matching route, or null when the path is not a Blossom endpoint.
 */
const getBlossomRoute = (path: string): BlossomRoute | null => {
	return BLOSSOM_ROUTES.find(route => route.path.test(path || "")) || null;
};

/**
 * Answers OPTIONS on Blossom endpoints with the methods each one supports and
 * refuses the rest with 405 (BUD-01 feature discovery). Mounted before the
 * global CORS middleware, which would otherwise answer every preflight with the
 * same method list. Non-Blossom paths go straight to the next middleware.
 *
 * @param req - The request object.
 * @param res - The response object.
 * @param next - The next middleware.
 */
const blossomMethods = (req: Request, res: Response, next: NextFunction): void => {

	const route = getBlossomRoute(req.path);
	if (!route) return next();

	const allow = route.methods.join(", ");

	if (req.method == "OPTIONS") {
		res.setHeader("Allow", allow);
		res.setHeader("Access-Control-Allow-Origin", "*");
		res.setHeader("Access-Control-Allow-Methods", allow);
		res.setHeader("Access-Control-Allow-Headers", CORS_ALLOWED_HEADERS);
		res.setHeader("Access-Control-Expose-Headers", CORS_EXPOSED_HEADERS);
		res.setHeader("Access-Control-Max-Age", "86400");
		res.status(204).end();
		return;
	}

	if (!route.methods.includes(req.method) && !route.passthrough.includes(req.method)) {
		res.setHeader("Allow", allow);
		res.setHeader("Access-Control-Allow-Origin", "*");
		res.setHeader("Access-Control-Expose-Headers", CORS_EXPOSED_HEADERS);
		res.setHeader("X-Reason", `Method ${req.method} not allowed on this endpoint`);
		res.status(405).send({status: "error", message: `Method ${req.method} not allowed on this endpoint`});
		return;
	}

	next();
};

export { CORS_ALLOWED_HEADERS, CORS_EXPOSED_HEADERS, getBlossomRoute, blossomMethods };
