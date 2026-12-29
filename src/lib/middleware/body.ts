import { NextFunction, Request, RequestHandler, Response } from "express";
import { logger } from "../logger.js";
import { getClientInfo } from "../security/ips.js";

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

export { parseBody };
