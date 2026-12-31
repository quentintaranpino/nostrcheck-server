import { Request, Response } from "express";

import { logger } from "../lib/logger.js";
import { answerMcp } from "../lib/mcp.js";
import { isIpAllowed } from "../lib/security/ips.js";
import { getConfig, isModuleEnabled, isOwnHost } from "../lib/config/core.js";

const handleMcp = async (req: Request, res: Response): Promise<Response> => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`handleMcp - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

	// Check if current module is enabled
	if (!isModuleEnabled("register", req.hostname) || getConfig(req.hostname, ["register", "assistants"]) === false) {
		return res.status(404).send({"status": "error", "message": "Not found"});
	}

	// The same public answers for any site, and no cookie is read. Only another name for this server is refused.
	if (!isOwnHost(req.hostname)) {
		logger.info(`handleMcp - Request for another host | IP:`, reqInfo.ip);
		return res.status(403).send({"status": "error", "message": "This server doesn't answer for that host"});
	}

	const answer = await answerMcp(req.body, name => req.get(name), req.hostname);
	logger.debug(`handleMcp - ${String(req.body?.method).slice(0, 40)} - ${answer.status}`, "|", reqInfo.ip);
	return answer.body ? res.status(answer.status).json(answer.body) : res.status(answer.status).end();
};

export { handleMcp };
