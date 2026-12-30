import { Request } from "express";
import rateLimit from "express-rate-limit";
import { ResultMessagev2 } from "../../interfaces/server.js";
import { getConfig, isModuleEnabled } from "../config/core.js";
import { getClientInfo } from "./ips.js";
import { limitedBy } from "./net.js";
import { LimitExtras } from "../../interfaces/security.js";

/**
 * Creates a rate limiter middleware for express applications.
 *
 * @param limit - The maximum number of requests that a client can make in a window of time. Default is 150.
 * @param message - The message to send back to the client when they hit the rate limit. Default is "hold your horses! Too many requests cowboy, please try again later".
 * @param windowMS - The duration of the window of time in which the client can make up to 'limit' requests. The duration is in milliseconds. Default is 1 minutes.
 * @param onlyDone - Count only the requests that worked: one that was refused doesn't use the limit up.
 * @param skip - Requests that don't count, nor are refused.
 * @param extras - Where it counts, in memory by default, and who is told when it stops a connection.
 *
 * @returns An instance of rate limit middleware configured with the provided or default parameters.
 */
const limiter = (limit:number = 0, message?: ResultMessagev2, windowMS:number = 1 * 60 * 1000, onlyDone: boolean = false, skip?: (req: Request) => Promise<boolean>, extras: LimitExtras = {}) => {

    if (limit == 0) {
        limit = getConfig(null, ["security", "maxDefaultRequestMinute"]);
    }

    if (!isModuleEnabled("security",""))   return (_req:any, _res:any, next:any) => { next(); }
   
    if (!message)  message = { status: "error", message: "Rate limit exceeded. Try again in a few minutes."};

    const reason = message.message;
    return rateLimit({
        windowMs: windowMS, 
        limit: limit, 
        standardHeaders: 'draft-7',
        message: message,
        legacyHeaders: false, 
        skipFailedRequests: onlyDone,
        ...(skip ? { skip } : {}),
        ...(extras.store ? { store: extras.store } : {}),
        // Same address the bans use; req.ip believes X-Forwarded-For from anyone.
        keyGenerator: (req) => limitedBy(getClientInfo(req).ip || req.ip || ""),
        // Blossom clients read the reason from X-Reason (BUD-01).
        handler: (req, res, _next, options) => {
            extras.stopped?.(limitedBy(getClientInfo(req).ip || req.ip || ""));
            res.setHeader("X-Reason", reason);
            res.status(options.statusCode).send(options.message);
        },
    })
}

export { limiter };
