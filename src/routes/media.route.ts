import { Application, NextFunction, Request, RequestHandler, Response } from "express";
import express from "express";
import { uploadBlossom, uploadNip96, getMedia, deleteMedia, updateMediaVisibility, headMedia, headUpload, getMediaList, reportBlob, getUploadJob } from "../controllers/media.js";
import { NIP96Data } from "../controllers/nostr.js";
import { limiter } from "../lib/security/core.js";
import { getConfig, getModuleInfo } from "../lib/config/core.js";
import { ipGateMiddleware, multipartUploadMiddleware, rawUploadMiddleware } from "../lib/middleware/upload.js";
import { loadCdnPage } from "../controllers/frontend.js";
import { logger } from "../lib/logger.js";
import { getClientInfo } from "../lib/security/ips.js";

// Body parser errors (malformed JSON, body too large) answer here with an X-Reason
// instead of reaching Express's HTML error page.
const parseBody = (parser: RequestHandler): RequestHandler => (req: Request, res: Response, next: NextFunction) => {
	parser(req, res, (err?: any) => {
		if (!err) return next();
		const status = Number(err.status) >= 400 && Number(err.status) < 500 ? Number(err.status) : 400;
		const reason = status == 413 ? "Request body too large" : "Malformed request body";
		logger.debug(`parseBody - ${reason}: ${err.message} | ${getClientInfo(req).ip}`);
		res.setHeader("X-Reason", reason);
		res.status(status).send({status: "error", message: reason});
	});
};

// A controller that throws must still answer: without this the request hangs until the client gives up.
const handle = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => {
	fn(req, res).catch((err) => {
		logger.error(`handle - Unhandled error on ${req.method} ${req.path}: ${err} | ${getClientInfo(req).ip}`);
		if (res.headersSent) { if (!res.writableEnded) res.end(); return; }
		res.setHeader("X-Reason", "Internal server error");
		res.status(500).send({status: "error", message: "Internal server error"});
	});
};

export const loadMediaEndpoint = async (app: Application, version:string): Promise<void> => {

	const base = `/api/${version}${getModuleInfo("media", "")?.path}`;
	// Root-level routes (/upload, /mirror, /media, ...) are exclusive to v2.
	// Otherwise v1 (loaded first) wins the match in Express and the modern
	// Blossom flow never gets to run.
	const isV2 = version === "v2";
	const withRoot = (paths: string[]) => isV2 ? paths : paths.filter(p => p.startsWith(`${base}`));

	// PUT (mirror)
	app.put(
		withRoot([`${base}/mirror`, `/mirror`]),
		parseBody(express.json()),
		limiter(getConfig(null, ["security", "media", "maxUploadsMinute"])),
		handle((req, res) => uploadBlossom(req, res, version))
	);

	// PUT /<sha256> (Blossom BUD-13 upload, bound to the hash in the path)
	app.put(
		withRoot([`${base}/:id([a-fA-F0-9]{64})(\\.[a-zA-Z0-9._-]{1,15})?`, `/:id([a-fA-F0-9]{64})(\\.[a-zA-Z0-9._-]{1,15})?`]),
		limiter(getConfig(null, ["security", "media", "maxUploadsMinute"])),
		ipGateMiddleware(),
		rawUploadMiddleware(),
		handle((req, res) => uploadBlossom(req, res, version))
	);

	// POST /<sha256> (Blossom BUD-13 mirror). Body: sources, one per line. Raw bytes, so
	// BUD13.ts decodes them as UTF-8 whatever the Content-Type says.
	app.post(
		withRoot([`${base}/:id([a-fA-F0-9]{64})(\\.[a-zA-Z0-9._-]{1,15})?`, `/:id([a-fA-F0-9]{64})(\\.[a-zA-Z0-9._-]{1,15})?`]),
		parseBody(express.raw({ type: () => true, limit: "16kb" })),
		limiter(getConfig(null, ["security", "media", "maxUploadsMinute"])),
		handle((req, res) => uploadBlossom(req, res, version))
	);

	// POST (NIP96 upload)
	app.post(
		`${base}`,
		limiter(getConfig(null, ["security", "media", "maxUploadsMinute"])),
		ipGateMiddleware(),
		multipartUploadMiddleware(),
		handle((req, res) => uploadNip96(req, res, version))
	);

	// PUT (Blossom upload)
	app.put(
		withRoot([`${base}/upload`, `/upload`]),
		limiter(getConfig(null, ["security", "media", "maxUploadsMinute"])),
		ipGateMiddleware(),
		rawUploadMiddleware(),
		handle((req, res) => uploadBlossom(req, res, version))
	);

	// PUT (Blossom BUD-05 media upload). Auth event must carry t=media.
	// ${base}/media is cdn.<domain>/media after the nginx rewrite.
	app.put(
		withRoot([`${base}`, `${base}/media`, `/media`]),
		limiter(getConfig(null, ["security", "media", "maxUploadsMinute"])),
		ipGateMiddleware(),
		rawUploadMiddleware(),
		handle((req, res) => uploadBlossom(req, res, version))
	);

	// HEAD upload (Blossom)
	app.head(
		withRoot([`${base}/upload`, `/upload`]),
		limiter(),
		handle(headUpload)
	);

	// HEAD media (Blossom BUD-05 pre-flight). Same validation as HEAD /upload.
	// The root of cdn.<domain> is ${base} after the nginx rewrite: HEAD there is
	// the home page, answered by the GET route like on the main domain.
	app.head(
		withRoot([`${base}`, `${base}/media`, `/media`]),
		(req, _res, next) => (req.hostname.startsWith("cdn.") && /^\/api\/v\d+\/media\/?$/.test(req.path)) ? next("route") : next(),
		limiter(),
		handle(headUpload)
	);

	// PUT report (Blossom BUD-09)
	app.put(
		withRoot([`${base}/report`, `/report`]),
		parseBody(express.json()),
		limiter(),
		handle(reportBlob)
	);

	// DELETE (NIP96 & Blossom)
	app.delete(
		withRoot([`${base}/:id([a-fA-F0-9]{64})(\\.[a-zA-Z0-9._-]{1,15})?`,`/:id([a-fA-F0-9]{64})(\\.[a-zA-Z0-9._-]{1,15})?`]),
		limiter(),
		handle((req, res) => deleteMedia(req, res, version))
	);

	// HEAD file (Blossom)
	app.head(
		withRoot([ `${base}/:sha([a-fA-F0-9]{64})(\\.[a-zA-Z0-9._-]{1,15})?`, `/:sha([a-fA-F0-9]{64})(\\.[a-zA-Z0-9._-]{1,15})?`]),
		limiter(1000),
		handle(headMedia)
	);

	// Blossom media list
	app.get(
		withRoot([`${base}/list/:pubkey([a-fA-F0-9]{64})`, `/list/:pubkey([a-fA-F0-9]{64})`, `${base}/listpublic`, `${base}/vanity/:pubkey([a-fA-F0-9]{64})`]),
		limiter(1000),
		handle(getMediaList)
	);

	// NIP-96 media list
	app.get(
		withRoot([`${base}`, `/`]),
		limiter(1000),
		(req, res, next) => {
			const { page, count, before } = req.query;
			if (page !== undefined || count !== undefined || before !== undefined) {
				return handle(getMediaList)(req, res);
			}
			return next();
		}
	);

	// GET how a deferred PUT /media is going (Prefer: respond-async)
	app.get(
		withRoot([`${base}/processing/:job([a-f0-9]{32})`, `/processing/:job([a-f0-9]{32})`]),
		limiter(1000),
		handle(getUploadJob)
	);

	// GET file
	app.get(withRoot([`${base}/:param1?/:param2?`, `/media/:param1?/:param2?`, `/:param1([a-fA-F0-9]{64})(.[a-zA-Z0-9._-]{1,15})?(/:param2([a-fA-F0-9]{64})(.[a-zA-Z0-9._-]{1,15})?)?`]),
	limiter(1000),
	(req, res) => {

		// No parameters, load CDN frontend
		if (req.params.param1 == undefined && req.params.param2 == undefined) {

			// Redirect cdn subdomain requests for frontend.
			if (req.hostname.startsWith("cdn.")) {
				return res.redirect(301, `https://${req.hostname.replace(/^cdn\./, "")}/media`);
			}

			// CDN frontend
			loadCdnPage(req, res, version) 
			return;
		}

		// cdn.<domain>/media is the CDN page on the main domain, same as its root.
		if (req.hostname.startsWith("cdn.") && req.params.param1 == "media" && req.params.param2 == undefined) {
			return res.redirect(301, `https://${req.hostname.replace(/^cdn\./, "")}/media`);
		}

		// Get media by URL, get Media by ID.
		handle((req, res) => getMedia(req, res, version))(req, res);
	});

	// PUT (visibility)
	app.put(`${base}/:fileId/visibility/:visibility`, limiter(), (req, res) => { updateMediaVisibility(req, res, version) } );

	// NIP96 json file
	app.get([`/.well-known/nostr/nip96.json`, `/api/v2/nip96`], limiter(), NIP96Data);

	// Blossom paths no route above answered: a plain 404 with a reason, not Express's HTML page.
	if (isV2) {
		app.all([`/upload`, `/mirror`, `/report`, `/list/:pubkey([a-fA-F0-9]{64})`, `/:id([a-fA-F0-9]{64})(\\.[a-zA-Z0-9._-]{1,15})?`], (_req, res) => {
			res.setHeader("X-Reason", "Not found");
			res.status(404).send({status: "error", message: "Not found"});
		});
	}

};