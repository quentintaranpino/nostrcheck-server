import cors from "cors";
import express from "express";
import helmet from "helmet";
import { asset, assetsDir, assetsRoute, islandAssets, loadAssetManifest } from "./lib/frontend/assets.js";
import { robot } from "./lib/frontend/robot.js";
import { sizeText } from "./lib/frontend/size.js";
import { homeMesh } from "./lib/frontend/mesh.js";
import { moduleWords } from "./lib/frontend/modules.js";
import { DRAWING_POLICY, pagePolicy, themeScript } from "./lib/frontend/csp.js";
import { isPageShown } from "./lib/config/core.js";
import { hasIconSvg, siteImagesVersion, siteLogo, siteLook } from "./lib/frontend/look.js";
import { blossomMethods, CORS_ALLOWED_HEADERS, CORS_EXPOSED_HEADERS } from "./lib/blossom/BUD01.js";

// The v8 pages can't render without the client bundle. Stop here, with the
// reason, rather than start and serve them broken.
try {
	loadAssetManifest();
} catch (e) {
	console.error(e instanceof Error ? e.message : e);
	process.exit(1);
}

const app = express();

app.set('trust proxy', 1); 
app.set("view engine", "ejs")
app.set('views','./src/pages/');
app.set("view cache", false); // server.ts turns it on in production
app.locals.cache = false;   
app.locals.asset = asset;
app.locals.islandAssets = islandAssets;
app.locals.robot = robot;
app.locals.sizeText = sizeText;
app.locals.homeMesh = homeMesh;
app.locals.moduleWords = moduleWords;
app.locals.themeScript = themeScript;
app.locals.siteLook = siteLook;
app.locals.isPageShown = isPageShown;
app.locals.siteImagesVersion = siteImagesVersion;
app.locals.siteLogo = siteLogo;
app.locals.hasIconSvg = hasIconSvg;

// Every page goes out with its policy. Here and not in helmet: files, the API
// and the relay answer other sites and set their own.
const render = app.response.render;
app.response.render = function (this: express.Response, ...args: unknown[]) {
	this.setHeader("Content-Security-Policy", pagePolicy(this.req.secure));
	return (render as (...a: unknown[]) => void).apply(this, args);
} as typeof app.response.render;

// Requests still waiting for an answer and the age of the oldest, for the memstats line.
export const openRequests = new Map<object, number>();
// The gauges are registered in server.ts: importing diagnostics here would load
// the logger before the config, and it would start with its defaults.
app.use((req, res, next) => {
	openRequests.set(req, Date.now());
	res.once("close", () => openRequests.delete(req));
	next();
});

// Client bundle: every file name carries a content hash, so it can be cached
// forever. A miss ends here instead of walking the whole router.
app.use(assetsRoute, express.static(assetsDir, { immutable: true, maxAge: "1y", index: false }));
app.use(assetsRoute, (_req, res) => { res.status(404).end(); });
// Only /static: mounted on the root, every request (blobs, API, NIP-05) first
// asked the disk for a file of that name under pages/, a trip through the libuv
// pool that stalls with it. It also handed out the .ejs templates as files.
app.use('/static', express.static('./src/pages/static', {
	setHeaders: (res, file) => { if (file.endsWith(".svg")) res.setHeader("Content-Security-Policy", DRAWING_POLICY); },
}));
// Same-site navigations keep the full referrer (the login page uses it to send
// people back where they were); other sites only get the origin.
app.use(helmet({ contentSecurityPolicy: false, referrerPolicy: { policy: "strict-origin-when-cross-origin" } }));

// Blossom endpoints answer OPTIONS with their own method list and refuse the
// rest with 405 (BUD-01). Before cors(), which ends every preflight itself.
app.use(blossomMethods);

app.use(cors({
  origin: "*",
  methods: "GET,HEAD,PUT,POST,DELETE,OPTIONS",
  allowedHeaders: CORS_ALLOWED_HEADERS,
  exposedHeaders: CORS_EXPOSED_HEADERS,
  maxAge: 86400,
}));

export default app;