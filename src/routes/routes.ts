import { Application } from "express";
import { logger } from "../lib/logger.js";

import { loadNostraddressEndpoint } from "./nostraddress.route.js";
import { loadMediaEndpoint } from "./media.route.js";
import { loadLightningaddressEndpoint } from "./lightningaddress.route.js";
import { loadVerifyEndpoint } from "./verify.route.js";
import { loadRegisterEndpoint } from "./register.route.js";
import { loadDomainsEndpoint } from "./domains.route.js";
import { loadAdminEndpoint } from "./admin.route.js";
import { loadFrontendEndpoint } from "./frontend.route.js";
import { loadPaymentsEndpoint } from "./payments.route.js";
import { loadPluginsEndpoint } from "./plugins.route.js";
import { loadRelayRoutes } from "./relay.route.js";
import { loadUserEndpoint } from "./user.route.js";
import { loadMcpEndpoint } from "./mcp.route.js";
import { Server } from "http";
import { getModules, isModuleEnabled } from "../lib/config/core.js";
import { limiter } from "../lib/security/core.js";
import { loadNotFoundPage } from "../controllers/frontend.js";

// Load API modules
const loadAPI = async (app: Application, version:string, httpServer: Server): Promise<boolean> => {

	logger.debug("Loading API modules", "version: " + version);

	for (const m of getModules(null, false)) {

		logger.debug("Loading module: " + m.name + " version: " + version)

		switch (m.name) {
			case "nostraddress":
				await loadNostraddressEndpoint(app, version);
				break;
			case "media":
				await loadMediaEndpoint(app, version);
				break;
			case "lightning":
				await loadLightningaddressEndpoint(app, version);
				break;
			case "verify":
				await loadVerifyEndpoint(app, version);
				break;
			case "register":
				await loadRegisterEndpoint(app, version);
				break;
			case "domains":
				await loadDomainsEndpoint(app, version);
				break;
			case "admin":
				await loadAdminEndpoint(app, version);
				break;
			case "relay":
				await loadRelayRoutes(app, version, httpServer);
				break;
			case "payments":
				await loadPaymentsEndpoint(app, version);
				break;
			case "plugins":
				await loadPluginsEndpoint(app, version);
				break;
			case "frontend":
				await loadFrontendEndpoint(app, version);
				await loadUserEndpoint(app, version);
				break;
			default:
				break;
		}
	}

	return true;
};

// Initialise routes
const loadAPIs = async (app: Application, httpServer: Server) => {
	await loadAPI(app, "v1", httpServer);
	await loadAPI(app, "v2", httpServer);
	await loadMcpEndpoint(app);

	// Nothing answered. A person on the site gets a page; clients, the API and
	// the cdn. and relay. hosts keep the plain 404.
	app.get("*", (req, _res, next) => {
		const person = (req.headers.accept || "").includes("text/html")
			&& !/^\/(api|static|\.well-known)(\/|$)/.test(req.path)
			&& !/^(cdn|relay)\./.test(req.hostname)
			&& isModuleEnabled("frontend", req.hostname);
		next(person ? undefined : "route");
	}, limiter(), (req, res) => { loadNotFoundPage(req, res); });
}

export { loadAPIs };