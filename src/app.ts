import cors from "cors";
import express from "express";
import { registerGauge } from "./lib/diagnostics.js";
import helmet from "helmet";
import { asset, assetsDir, assetsRoute, islandAssets, loadAssetManifest } from "./lib/frontend/assets.js";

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

// Requests still waiting for an answer and the age of the oldest, for the memstats line.
const openRequests = new Map<object, number>();
registerGauge("http.open", () => openRequests.size);
registerGauge("http.oldestMs", () => { let min = Infinity; for (const t of openRequests.values()) if (t < min) min = t; return min === Infinity ? 0 : Date.now() - min; });
app.use((req, res, next) => {
	openRequests.set(req, Date.now());
	res.once("close", () => openRequests.delete(req));
	next();
});

// Client bundle: every file name carries a content hash, so it can be cached
// forever. A miss ends here instead of walking the whole router.
app.use(assetsRoute, express.static(assetsDir, { immutable: true, maxAge: "1y", index: false }));
app.use(assetsRoute, (_req, res) => { res.status(404).end(); });
app.use(express.static('./src/pages/'));
app.use('/static/js/modules/nostr-tools/', express.static('./node_modules/nostr-tools'));
// Same-site navigations keep the full referrer (the login page uses it to send
// people back where they were); other sites only get the origin.
app.use(helmet({ contentSecurityPolicy: false, referrerPolicy: { policy: "strict-origin-when-cross-origin" } }));

app.use(cors({
  origin: "*",
  methods: "GET,HEAD,PUT,POST,DELETE,OPTIONS",
  allowedHeaders: "Authorization,Content-Type,X-Lightning,X-Lightning-Amount,X-Content-Length,X-Content-Type,X-Sha-256,X-Content-Transform,*",
  exposedHeaders: "Authorization,Content-Type,X-Lightning,X-Lightning-Amount,WWW-Authenticate,X-Reason,*",
  maxAge: 86400,
}));

// BUD-12: clients detect list/delete support from Allow as well as the CORS methods.
app.options("*", (_req, res, next) => { res.setHeader("Allow", "GET,HEAD,PUT,POST,DELETE,OPTIONS"); next(); }, cors({
  origin: "*",
  methods: "GET,HEAD,PUT,POST,DELETE,OPTIONS",
  allowedHeaders: "Authorization,Content-Type,X-Lightning,X-Lightning-Amount,X-Content-Length,X-Content-Type,X-Sha-256,X-Content-Transform,*",
  exposedHeaders: "Authorization,Content-Type,X-Lightning,X-Lightning-Amount,WWW-Authenticate,X-Reason,*",
  maxAge: 86400,
}));

export default app;