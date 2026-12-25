// https://github.com/hzrd149/blossom/blob/master/buds/01.md

import { NextFunction, Request, Response } from "express";

// Shared by the global CORS middleware and the Blossom preflight below.
const CORS_ALLOWED_HEADERS = "Authorization,Content-Type,X-Lightning,X-Lightning-Amount,X-Content-Length,X-Content-Type,X-Sha-256,Prefer,*";
const CORS_EXPOSED_HEADERS = "Allow,Authorization,Content-Type,Content-Length,Content-Range,Accept-Ranges,ETag,X-Lightning,X-Lightning-Amount,WWW-Authenticate,X-Reason,Location,Retry-After,Preference-Applied,*";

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
	{ path: /^\/list\/[0-9a-fA-F]{64}\/?$/, methods: ["GET", "HEAD", "OPTIONS"], passthrough: [] },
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
 * The Blossom path of a request. The cdn.<domain> hosts are proxied by nginx to
 * /api/v2/media/, so cdn.<domain>/upload arrives as /api/v2/media/upload: strip
 * the prefix there so both hosts answer the same.
 *
 * @param req - The request object.
 * @returns The path as the client sent it to the Blossom host.
 */
const blossomRequestPath = (req: Request): string => {
	const path = req.path || "";
	if (!(req.hostname || "").startsWith("cdn.")) return path;
	const match = path.match(/^\/api\/v\d+\/media(\/.*)?$/);
	return match ? (match[1] || "/") : path;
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

	const route = getBlossomRoute(blossomRequestPath(req));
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

/**
 * BUD-11 endpoint of an upload request, which decides the `t` verb its token needs.
 * `media` only for PUT / HEAD on the media endpoint itself (`/media`, or the bare
 * `/api/vN/media` base); /mirror is `mirror` (verb `upload`); everything else,
 * `/upload`, `/api/vN/media/upload` and `/<sha256>` included, is `upload`.
 *
 * @param method - The request method.
 * @param path - The request path, without query string. Any case and with or without
 * trailing slash, as Express routes it.
 * @returns upload, media or mirror.
 */
const getUploadEndpoint = (method: string, path: string): "upload" | "media" | "mirror" => {
	const target = (path || "").replace(/\/+$/, "").toLowerCase();
	if (/\/mirror$/.test(target)) return "mirror";
	// /api/vN/media/media is cdn.<domain>/media after the nginx rewrite.
	if ((method == "PUT" || method == "HEAD") && /^((\/api\/v\d+)?\/media|\/api\/v\d+\/media\/media)$/.test(target)) return "media";
	return "upload";
};

type RangeResult =
	| { status: "full" }
	| { status: "partial", start: number, end: number }
	| { status: "unsatisfiable" };

/**
 * Parses a Range header against a blob size (RFC 9110 14.2, single range only).
 * Anything malformed, multi-range or with start > end is ignored and the blob
 * goes out whole, as the RFC allows. Only a start at or past the end of the
 * blob is unsatisfiable (416).
 *
 * @param range - The Range header value.
 * @param size - The blob size in bytes.
 * @returns full, partial (inclusive start/end, end clamped to size - 1) or unsatisfiable.
 */
const parseRangeHeader = (range: string | undefined, size: number): RangeResult => {

	if (range == undefined || range == "") return { status: "full" };

	const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
	if (!match || (match[1] == "" && match[2] == "")) return { status: "full" };

	// Suffix range: the last N bytes.
	if (match[1] == "") {
		const suffix = Number(match[2]);
		if (suffix == 0 || size == 0) return { status: "unsatisfiable" };
		return { status: "partial", start: Math.max(0, size - suffix), end: size - 1 };
	}

	const start = Number(match[1]);
	const end = match[2] == "" ? size - 1 : Number(match[2]);
	if (match[2] != "" && start > end) return { status: "full" };
	if (start >= size) return { status: "unsatisfiable" };

	return { status: "partial", start, end: Math.min(end, size - 1) };
};

export { CORS_ALLOWED_HEADERS, CORS_EXPOSED_HEADERS, getBlossomRoute, blossomMethods, blossomRequestPath, getUploadEndpoint, parseRangeHeader };
