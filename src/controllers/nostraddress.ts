import { Request, Response } from "express";

import { dbMultiSelect } from "../lib/database/core.js";
import { logger } from "../lib/logger.js";
import { nostrAddressResult } from "../interfaces/register.js";
import { ResultMessagev2 } from "../interfaces/server.js";
import { isIpAllowed } from "../lib/security/ips.js";
import { getConfig, isModuleEnabled } from "../lib/config/core.js";
import { initRedis } from "../lib/redis/client.js";
import { addressCacheKey } from "../lib/addresscache.js";
import { LISTED_ROW } from "../lib/accounts.js";

const redisCore = await initRedis(0, false);

const getNostraddress = async (req: Request, res: Response): Promise<Response> => {

    // Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`getNostraddress - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

	// Check if current module is enabled
	if (!isModuleEnabled("nostraddress", req.hostname)) {
        logger.info(`getNostraddress - Attempt to access a non-active module: nostraddress | IP:`, reqInfo.ip);
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	const name = req.query.name as string || "";
	const nameLength = name.length || 0;
	const servername = req.hostname;
	
	if (name == "" || nameLength > 50) {
		logger.info(`getNostraddress - ${name === "" ? "Name not specified" : "Name is too long"}`, reqInfo.ip);
		const result: ResultMessagev2 = {
			status: "error",
			message:  name === "" ? "Name not specified" : "Name is too long",
		};
		return res.status(400).send(result);
	}

	// The domain itself is the server, whoever is called "public" somewhere.
	if (name == "_") return res.status(200).send({ names: { _: getConfig(servername, ["server", "pubkey"]) } });

	const cached = await redisCore.get(addressCacheKey(name, servername));
	if (cached) {
		logger.info(`getNostraddress - ${name} : ${cached} | cached:`, true, reqInfo.ip);
		return res.status(200).send({ names: { [name]: cached } });
	}

	// registered.username is latin1: a name outside it can't be registered, and
	// comparing it there is a collation error rather than a miss.
	const pubkey = /[^\x20-\xFF]/.test(name) ? undefined : (await dbMultiSelect(["hex"],"registered", `username = ? and domain = ? and ${LISTED_ROW}`, [name, servername]))[0]?.hex?.toLowerCase();
	if (pubkey == undefined) {
		logger.info(`getNostraddress - ${name} is not found on ${servername}`, reqInfo.ip);
		const result: ResultMessagev2 = {
			status: "error",
			message: `${name} is not found on ${servername}`,
		};
		return res.status(404).send(result);
	}

	const result: nostrAddressResult = {
		names: { 
			[name]: pubkey
		}
	};

	await redisCore.set(addressCacheKey(name, servername), pubkey, {
		EX: getConfig(req.hostname, ["redis", "expireTime"]),
	});
	logger.debug(`getNostraddress - Setting cache for ${name} : ${result.names[name]}`, reqInfo.ip);

	logger.info(`getNostraddress - ${name} : ${pubkey} | cached:`, false, reqInfo.ip);
	return res.status(200).send(result);

};

export { getNostraddress };