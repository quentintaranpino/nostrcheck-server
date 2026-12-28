import { NextFunction, RequestHandler, Request, Response } from "express";
import multer from "multer";

import { getConfig } from "../config/core.js";
import { logger } from "../logger.js";
import { getClientInfo, isIpAllowed } from "../security/ips.js";
import getRawBody from "raw-body";
import { Readable } from "stream";

// A body cut inside a file makes the parser fail twice. multer 1.x stops listening after
// the first time, and an error with nobody listening ends the process.
const keepParserHeard = (req: Request): void => {
    const pipe = req.pipe;
    req.pipe = function (this: Request, parser: any, options?: any) {
        req.pipe = pipe;
        const clear = parser.removeAllListeners;
        parser.removeAllListeners = function (...names: any[]) {
            clear.apply(parser, names);
            parser.on("error", () => {});
            return parser;
        };
        return pipe.call(req, parser, options);
    } as typeof req.pipe;
};

const multipartUploadMiddleware  = (): RequestHandler => {
    return (req, res, next) => {
        keepParserHeard(req);
        const host = req.hostname;
        const maxMB = Number(getConfig(host, ["media", "maxMBfilesize"]));
        const upload = multer({
        storage: multer.memoryStorage(),
        // Only the first file is ever read; more parts would sit in memory for nothing.
        limits: { fileSize: maxMB * 1024 * 1024, files: 1, fields: 32, fieldSize: 64 * 1024, parts: 40 },
        });
        upload.any()(req, res, err => {
        if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
            logger.debug("uploadFile - Upload attempt failed: File too large", "|", getClientInfo(req).ip);
            res.setHeader("X-Reason", `File too large, max is ${maxMB}MB`);
            return res.status(413).send({ status: "error", message: `File too large, max is ${maxMB}MB` });
        }
        if (err instanceof multer.MulterError) {
            logger.debug(`uploadFile - Upload attempt failed: ${err.code}`, "|", getClientInfo(req).ip);
            res.setHeader("X-Reason", "Too many parts, send one file per request");
            return res.status(400).send({ status: "error", message: "Too many parts, send one file per request" });
        }
        if (err) {
            logger.debug(`uploadFile - Upload attempt failed: ${err.message}`, "|", getClientInfo(req).ip);
            res.setHeader("X-Reason", "Malformed request body");
            return res.status(400).send({ status: "error", message: "Malformed request body" });
        }
        next();
        });
    };
};
  
const rawUploadMiddleware  = (): RequestHandler => {
    return async (req: Request, res: Response, next: NextFunction) => {
      const host = req.hostname;
      const maxMB = getConfig(host, ["media", "maxMBfilesize"]) as number;
      try {
        const buf = await getRawBody(req, { limit: maxMB * 1024 * 1024 });
        const fakeFile = {
          fieldname: "file",
          originalname: "blob",
          encoding: "7bit",
          mimetype: req.headers["content-type"] || "application/octet-stream",
          buffer: buf,
          size: buf.length,
          stream: Readable.from(buf),
          destination: "",
          filename: "blob",
          path: ""
        };
        // @ts-ignore
        req.files = [fakeFile];
        next();
      } catch (err: any) {
        if (err.type === "entity.too.large") {
          logger.debug("rawUploadFile - Upload attempt failed: File too large", "|", getClientInfo(req).ip);
          res.setHeader("X-Reason", `File too large, max is ${maxMB}MB`);
          return res.status(413).send({ status: "error", message: `File too large, max is ${maxMB}MB` });
        }
        // Aborted or malformed body (raw-body sets the status): answer it here, with a reason.
        logger.debug(`rawUploadFile - Upload attempt failed: ${err.message}`, "|", getClientInfo(req).ip);
        const status = Number(err.status) >= 400 && Number(err.status) < 500 ? Number(err.status) : 400;
        res.setHeader("X-Reason", "Malformed request body");
        return res.status(status).send({ status: "error", message: "Malformed request body" });
      }
    };
};

// Banned or rate-limited IPs are refused before the body is read: multer and raw-body
// buffer the whole file in memory, so a refused client could still fill the heap.
// The result is kept for the controller, so the request is only counted once.
const ipGateMiddleware = (): RequestHandler => {
    return async (req: Request, res: Response, next: NextFunction) => {
      const reqInfo = await isIpAllowed(req);
      if (reqInfo.banned == true) {
        logger.debug(`ipGate - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        res.setHeader("X-Reason", reqInfo.comments);
        res.setHeader("Connection", "close");
        return res.status(403).send({ status: "error", message: reqInfo.comments });
      }
      res.locals.reqInfo = reqInfo;
      next();
    };
};

export { ipGateMiddleware, multipartUploadMiddleware, rawUploadMiddleware };