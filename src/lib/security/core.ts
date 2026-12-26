import rateLimit from "express-rate-limit";
import { ResultMessagev2 } from "../../interfaces/server.js";
import { getConfig, isModuleEnabled } from "../config/core.js";
import { getClientInfo } from "./ips.js";

/**
 * Creates a rate limiter middleware for express applications.
 *
 * @param limit - The maximum number of requests that a client can make in a window of time. Default is 150.
 * @param message - The message to send back to the client when they hit the rate limit. Default is "hold your horses! Too many requests cowboy, please try again later".
 * @param windowMS - The duration of the window of time in which the client can make up to 'limit' requests. The duration is in milliseconds. Default is 1 minutes.
 * @param onlyDone - Count only the requests that worked: one that was refused doesn't use the limit up.
 *
 * @returns An instance of rate limit middleware configured with the provided or default parameters.
 */
const limiter = (limit:number = 0, message?: ResultMessagev2, windowMS:number = 1 * 60 * 1000, onlyDone: boolean = false) => {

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
        // Same address the bans use; req.ip believes X-Forwarded-For from anyone.
        keyGenerator: (req) => getClientInfo(req).ip || req.ip || "",
        // Blossom clients read the reason from X-Reason (BUD-01).
        handler: (_req, res, _next, options) => {
            res.setHeader("X-Reason", reason);
            res.status(options.statusCode).send(options.message);
        },
    })
}

export { limiter };
