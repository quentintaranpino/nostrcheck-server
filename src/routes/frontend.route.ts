import { Application } from "express";
import express from "express";

import { 	loadDashboardPage,
			loadSettingsPage,
			loadMdPage,
			loadDocsPage,
			loadLoginPage,
			loadHomePage,
			loadProfilePage,
			loadNotePage,
			getNoteThread,
			loadGalleryPage,
			loadRegisterPage,
			loadDirectoryPage,
			loadToolsPage,
			loadResource,
			loadTheme,
			loadSitemap,
			loadRobots,
			unifiedSearch,
		} from "../controllers/frontend.js";
import { frontendLogin } from "../controllers/frontend.js";
import { confirmPassword, confirmSettings, signOutOthers, updatePassword } from "../controllers/confirm.js";
import { getAccountOffers, createAccountInvite, loadAccountPage, getAccount, getAccountFiles, getAccountTags, updateAccountFiles, payAccountStorage, depositToAccount } from "../controllers/account.js";
import { downloadAccountEvents, importAccountEvents, missingAccountFiles } from "../controllers/accounthistory.js";
import { logger } from "../lib/logger.js";
import { parseBody } from "../lib/middleware/body.js";
import { isPubkeyValid } from "../lib/authorization.js";
import { limiter } from "../lib/security/core.js";
import { getSiteManifest, isAutoLoginEnabled } from "../lib/frontend.js";
import { getClientInfo } from "../lib/security/ips.js";
import { faviconPaths } from "../interfaces/media.js";
import { NIP11Data } from "../controllers/nostr.js";
import { getConfig, isModuleEnabled } from "../lib/config/core.js";
import { defaultSettingsSection, getSettingsSection } from "../lib/frontend/admin.js";
import { getNavAvatar } from "../lib/frontend/avatar.js";

export const loadFrontendEndpoint = async (app: Application, version: string): Promise<void> => {

	// Signed-in pages show the key's avatar in the top bar and the tab bar (layout/nav, layout/tabbar).
	app.use(async (req, res, next) => {
		const statusPage = String(getConfig(req.hostname, ["server", "statusPage"]) ?? "").trim();
		if (statusPage.startsWith("https://")) res.locals.statusPage = statusPage;
		try {
			if (req.method == "GET" && req.session?.identifier && (req.headers.accept || "").includes("text/html")) {
				res.locals.navAvatar = await getNavAvatar(String(req.session.identifier), req.get("host") || req.hostname);
			}
		} catch { /* the plain icon stays */ }
		next();
	});

	// Legacy frontend routes
	app.get("/api", (_req, res) => {
		res.redirect("/api/v2/");
	});
	app.get("/api/v1", (_req, res) => {
		res.redirect("/api/v2/");
	});

	// Current v2 routes (index)
	app.get([`/api/${version}`, `/`], async (req, res) => {
		// The relay also answers WebSockets on the root of the main host, so clients and relay
		// testers ask for its NIP-11 here too. Vary keeps caches from mixing the two answers.
		res.setHeader("Vary", "Accept");
		if (req.path == "/" && (req.headers.accept || "").includes("application/nostr+json") && isModuleEnabled("relay", req.hostname)) {
			return NIP11Data(req, res);
		}
		if(req.originalUrl.slice(-1) !== '/') {
			return res.redirect(301, req.originalUrl + '/');
		}
		if (await isAutoLoginEnabled(req,res)){logger.info("Autologin enabled.  Showing alert on frontend", "|", getClientInfo(req).ip)}
		loadHomePage(req, res, version);
	});

	// Sends a signed-out visitor to the login page, which brings them back here after.
	const loginThenBack = (req: express.Request): string => `/login?next=${encodeURIComponent(req.originalUrl)}`;

	// Login page
	app.get([`/api/${version}/login`, `/login`], limiter(10), async (req, res) => {
		if (req.session.identifier != null && req.session.identifier != undefined && req.session.identifier != "") {
			res.redirect("/api/v2/");
		} else {
			if (await isAutoLoginEnabled(req,res)) {
				res.redirect("/api/v2/");
			} else {
				loadLoginPage(req, res, version);
			}
		}
	});

	// Login POST
	app.post(["/api/" + version + "/login/:param1?", "/login/:param1?"], 
		limiter(4), 
		express.json({limit: '1mb'}), 
		(req, res) => {
			frontendLogin(req, res);
		}
	);

	// Tos
	app.get([`/api/${version}/tos`, `/tos`], limiter(), async (req, res) => {
		if (await isAutoLoginEnabled(req,res)){logger.info("Autologin enabled.  Showing alert on frontend", "|", getClientInfo(req).ip)}
		loadMdPage(req,res,"tosFilePath",version);
	});

	// Privacy
	app.get([`/api/${version}/privacy`, `/privacy`], limiter(), async (req, res) => {
		if (await isAutoLoginEnabled(req,res)){logger.info("Autologin enabled.  Showing alert on frontend", "|", getClientInfo(req).ip)}
		loadMdPage(req,res,"privacyFilePath",version);
	});

	// Legal
	app.get([`/api/${version}/legal`, `/legal`], limiter(), async (req, res) => {
		if (await isAutoLoginEnabled(req,res)){logger.info("Autologin enabled.  Showing alert on frontend", "|", getClientInfo(req).ip)}
		loadMdPage(req,res,"legalFilePath",version);
	});

	// Documentation
	app.get([`/api/${version}/documentation`, `/documentation`, `/documentation/:guide`], limiter(), async (req, res) => {
		if (await isAutoLoginEnabled(req,res)){logger.info("Autologin enabled.  Showing alert on frontend", "|", getClientInfo(req).ip)}
		loadDocsPage(req,res,version);
	});

	// Gallery
	app.get([`/api/${version}/gallery`, `/gallery`, `/public`], limiter(),  async (req, res) => {
		if (await isAutoLoginEnabled(req,res)){logger.info("Autologin enabled.  Showing alert on frontend", "|", getClientInfo(req).ip)}
		loadGalleryPage(req,res,version);
	});

	// Register
	app.get([`/api/${version}/register`, `/register`], limiter(), async (req, res) => {
		if (await isAutoLoginEnabled(req,res)){logger.info("Autologin enabled.  Showing alert on frontend", "|", getClientInfo(req).ip)}
		loadRegisterPage(req,res,version);
	});

	// Directory
	app.get([`/api/${version}/directory`, `/directory`], limiter(), async (req, res) => {
		if (await isAutoLoginEnabled(req,res)){logger.info("Autologin enabled.  Showing alert on frontend", "|", getClientInfo(req).ip)}
		loadDirectoryPage(req,res,version);
	});

	// Tools
	app.get([`/api/${version}/tools`, `/tools`], limiter(), async (req, res) => {
		if (await isAutoLoginEnabled(req,res)){logger.info("Autologin enabled.  Showing alert on frontend", "|", getClientInfo(req).ip)}
		loadToolsPage(req,res,version);
	});

	// Converter: the box of the tools, only for keys
	app.get([`/api/${version}/converter`, `/converter`], limiter(), async (req, res) => {
		if (await isAutoLoginEnabled(req,res)){logger.info("Autologin enabled.  Showing alert on frontend", "|", getClientInfo(req).ip)}
		loadToolsPage(req,res,version,"converter");
	});

	// Dashboard: the overview, then one table per URL.
	app.get([`/api/${version}/dashboard`, `/dashboard`, `/dashboard/:section`], limiter(), async (req, res) => {
		if (req.session.identifier == null){
			res.redirect(loginThenBack(req));
		}else if (await isPubkeyValid(req.session.identifier, true) == false){
			res.redirect("/api/v2/");
		}else{
			if (await isAutoLoginEnabled(req,res)){logger.info("Autologin enabled.  Showing alert on frontend", "|", getClientInfo(req).ip)}
			loadDashboardPage(req,res,version,req.params.section || "");
		}
	});

	app.post("/settings/confirm", limiter(6), parseBody(express.json({ limit: "10kb" })), confirmSettings);

	// Settings: one section per URL. A wrong or missing section goes to the first one.
	app.get([`/api/${version}/settings`, `/settings`, `/settings/:section`], limiter(), async (req, res) => {
		if (req.session.identifier == null){
			res.redirect(loginThenBack(req));
		}else if (await isPubkeyValid(req.session.identifier, true) == false){
			res.redirect("/api/v2/");
		}else{
			const section = req.params.section || "";
			if (getSettingsSection(section) == null) {
				const domain = typeof req.query.domain === "string" && req.query.domain != "" ? `?domain=${encodeURIComponent(req.query.domain)}` : "";
				return res.redirect(`/settings/${defaultSettingsSection}${domain}`);
			}
			if (await isAutoLoginEnabled(req,res)){logger.info("Autologin enabled.  Showing alert on frontend", "|", getClientInfo(req).ip)}
			loadSettingsPage(req,res,version,section);
		}
	});

	// Your account: addresses, Lightning, storage, balance, Nostr profile; and your files
	app.get("/account", limiter(), (req, res) => { loadAccountPage(req, res, "overview"); });
	for (const view of ["files", "stats", "addresses", "invites", "profile", "relays", "servers"] as const) app.get(`/account/${view}`, limiter(), (req, res) => { loadAccountPage(req, res, view); });
	app.get(`/api/${version}/account`, limiter(), getAccount);
	app.post(`/api/${version}/account/invites`, limiter(30), express.json({ limit: "4kb" }), createAccountInvite);
	app.get(`/api/${version}/account/offers`, limiter(60), getAccountOffers);
	app.post(`/api/${version}/account/password`, limiter(10), parseBody(express.json({ limit: "4kb" })), updatePassword);
	app.post(`/api/${version}/account/signout`, limiter(10), signOutOthers);
	app.post(`/api/${version}/account/password/confirm`, limiter(6), parseBody(express.json({ limit: "10kb" })), confirmPassword);
	app.get(`/api/${version}/account/files`, limiter(), getAccountFiles);
	app.get(`/api/${version}/account/tags`, limiter(), getAccountTags);
	app.post(`/api/${version}/account/files`, limiter(), express.json({ limit: "64kb" }), updateAccountFiles);
	app.post(`/api/${version}/account/files/missing`, limiter(30), parseBody(express.json({ limit: "1mb" })), missingAccountFiles);
	// The notes: out as a file, in by batches. Checking 500 signatures keeps the server busy for about a second.
	app.get(`/api/${version}/account/events`, limiter(10), downloadAccountEvents);
	app.post(`/api/${version}/account/events`, limiter(30), parseBody(express.text({ type: ["application/x-ndjson", "application/json"], limit: "2mb" })), importAccountEvents);
	app.post(`/api/${version}/account/deposit`, limiter(), express.json({ limit: "4kb" }), depositToAccount);
	app.post(`/api/${version}/account/storage/pay`, limiter(), express.json({ limit: "4kb" }), payAccountStorage);

	// Public profile. Your own, without a name in the URL, is your account page now.
	app.get([`/api/${version}/profile/:param1?`, `/profile/:param1?`, `/u/:param1?`], limiter(), async (req, res) => {
		if (!req.params.param1 && req.session.identifier) return res.redirect("/account");
		if (await isAutoLoginEnabled(req,res)){
			logger.info("Autologin enabled. Showing alert on frontend", "|", getClientInfo(req).ip)
		}
		loadProfilePage(req,res,version);
	});

	// Page of one note. The ones this relay lacks are looked for on others.
	app.get("/n/:param1", limiter(60), (req, res) => { loadNotePage(req, res, version); });
	app.get("/n/:param1/thread", limiter(120), getNoteThread);

	// Serve dynamic resources with multi-tenant and fallback logic
	app.get("/static/resources/:filename", limiter(), loadResource);

	// Dynamic themes
	app.get("/static/css/theme.css", limiter(), loadTheme);

	// Unified search (users + media + events)
	app.get(`/api/${version}/search`, limiter(60), unifiedSearch);


	// Logout
	app.get("/api/" +  version + "/logout", limiter(), (req, res) => {
		req.session.destroy(async (err) => {
			if (err) {
				logger.error("Failed to destroy session:", err);
			}
			res.clearCookie("connect.sid");
			res.clearCookie("authkey");

			res.redirect("/api/" +  version + "/login");
		});
	});

	// Favicons
	app.get(
	[
		...faviconPaths,                    			// root (normal host)
		...faviconPaths.map(p => `/api/v2/media${p}`), 	// cdn subdomain favicons
		...faviconPaths.map(p => `/api/v2/relay${p}`)  	// relay subdomain favicons
	],
		limiter(), loadResource);

	// Manifest
	app.get(["/site.webmanifest", "/api/v2/media/site.webmanifest", "/api/v2/relay/site.webmanifest"], limiter(), getSiteManifest);

	// Sitemap
	app.get("/sitemap.xml", limiter(), loadSitemap);

	// robots.txt
	app.get("/robots.txt", loadRobots);

};
