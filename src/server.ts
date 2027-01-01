import { prepareApp } from "./controllers/config.js";

const startServer = async () => {

    // Initialise config and folders
    await prepareApp();
    const { default: app } = await import("./app.js");

    // Global config
    const { initGlobalConfig } = await import("./lib/config/core.js");
    await initGlobalConfig();

    // Initialise Database
    const { initDatabase } = await import("./lib/database/tables.js");
    await initDatabase();

    const { cleanTmpFolder } = await import("./lib/storage/local.js");
    cleanTmpFolder();

    // Counted by the dashboard overview as restarts.
    const { recordBoot } = await import("./lib/insights.js");
    await recordBoot();

    // Tenant config
    const { loadTenants } = await import("./lib/config/tenant.js");
    await loadTenants();

    // Initialise session cookies
    const { initSession } = await import("./lib/session.js");
    await initSession(app);

    // Downloads per file, for the uploaders' statistics.
    const { startDownloads, flushDownloads } = await import("./lib/downloads.js");
    startDownloads();

    // Visits to the pages, as numbers per day.
    const { countVisits, startVisits, flushVisits } = await import("./lib/visits.js");
    app.use(countVisits);
    startVisits();

    // Who uses the relay and what it refuses, as numbers per day.
    const { startUsage, flushUsage } = await import("./lib/relay/usage.js");
    startUsage();

    // Once a day, the addresses somebody should look at.
    const { startDoubts } = await import("./lib/doubts.js");
    startDoubts();
    const { startBackups, stopBackups } = await import("./lib/backup/core.js");
    startBackups();
    const { startReadyNotes } = await import("./lib/readynotes.js");
    startReadyNotes();

    // Migration from 0.5.0.
    const { migrateDBLocalpath } = await import("./controllers/config.js");
    migrateDBLocalpath().catch(error => console.error("migrateDBLocalpath - Error:", error));

    // Start server
    const { getConfig } = await import("./lib/config/core.js");
    // Compiled EJS templates are kept in production; elsewhere every render
    // reads them again, so template edits show without a restart.
    const cacheViews = getConfig(null, ["environment"]) == "production";
    app.set("view cache", cacheViews);
    app.locals.cache = cacheViews;
    // server.listenHost empty keeps Node's default (every interface). The
    // installer sets 127.0.0.1 so only the reverse proxy reaches the app.
    const listenPort = getConfig(null, ["server", "port"]);
    const listenHost = process.env.SERVER_LISTENHOST || getConfig(null, ["server", "listenHost"]);
    const server = listenHost ? app.listen(listenPort, listenHost) : app.listen(listenPort);

    // Stop (systemd, Docker): no more clients, then what the relay holds in RAM goes to disk.
    let stopping = false;
    const stop = async (signal: string): Promise<void> => {
        if (stopping) return;
        stopping = true;
        console.log(`${signal} received, saving the relay events`);
        // Docker kills at 10 seconds.
        setTimeout(() => { console.error("stop - Not finished in time"); process.exit(1); }, 9000).unref();
        try {
            server.close();
            stopBackups();
            const { wss } = await import("./routes/relay.route.js");
            wss?.clients.forEach(client => client.close(1012, "relay restarting"));
            const { drainRelay } = await import("./lib/relay/workers.js");
            const { drainMedia } = await import("./lib/media.js");
            const [left, uploads] = await Promise.all([drainRelay(), drainMedia(5000)]);
            if (uploads > 0) console.error(`stop - ${uploads} uploads were not finished`);
            if (left > 0) console.error(`stop - ${left} relay events could not be stored`);
            const { stopAutoImport } = await import("./lib/relay/store/autoimport.js");
            await stopAutoImport();
            const { closeRelayStore } = await import("./lib/relay/store/shadow.js");
            await closeRelayStore();
            await flushDownloads();
            await flushVisits();
            await flushUsage();
            const { stopPlugins } = await import("./lib/plugins/core.js");
            await stopPlugins();
        } catch (error) {
            console.error("stop - Error:", error);
        }
        process.exit(0);
    };
    process.on("SIGTERM", () => { stop("SIGTERM"); });
    process.on("SIGINT", () => { stop("SIGINT"); });

    // Initialise API modules
    const { loadAPIs } = await import("./routes/routes.js");
    await loadAPIs(app, server);

    // Memory and event loop stats in the log (logger.memoryLogSeconds).
    const { startDiagnostics, registerGauge, startStallWatch, startProbe, startHangWatch } = await import("./lib/diagnostics.js");
    const { openRequests } = await import("./app.js");
    registerGauge("http.open", () => openRequests.size);
    registerGauge("http.oldestMs", () => { let min = Infinity; for (const t of openRequests.values()) if (t < min) min = t; return min === Infinity ? 0 : Date.now() - min; });
    // The requests already running when the loop stopped: oldest first, path only.
    startStallWatch((since) => [...openRequests.entries()]
        .filter(([, start]) => start <= since)
        .sort((a, b) => a[1] - b[1])
        .slice(0, 5)
        .map(([req, start]) => `${(req as any).method} ${String((req as any).originalUrl || "").split("?")[0].slice(0, 80)} (${since - start}ms)`)
        .join(", "));
    startHangWatch((olderThan) => {
        const stuck = [...openRequests.entries()].filter(([, start]) => start <= olderThan).sort((a, b) => a[1] - b[1]);
        if (stuck.length == 0) return "";
        const paths = stuck.slice(0, 8).map(([req, start]) => `${(req as any).method} ${String((req as any).originalUrl || "").split("?")[0].slice(0, 80)} (${Math.round((Date.now() - start) / 1000)}s)`);
        return `${stuck.length} | ${paths.join(", ")}`;
    });
    // fs.stat goes through the libuv pool like every file read and sharp job.
    const { promises: fsProbe } = await import("fs");
    startProbe("fs", () => fsProbe.stat("."));
    const { initRedis } = await import("./lib/redis/client.js");
    const redisProbe = await initRedis(0, false);
    startProbe("redis", () => redisProbe.get("diagnostics:probe"));
    const { dbSimpleSelect } = await import("./lib/database/core.js");
    startProbe("db", () => dbSimpleSelect("mediafiles", "SELECT 1"));
    startDiagnostics();

    // Banned IPs to the Cloudflare list (security.cloudflare). In the background:
    // it waits on the Cloudflare API and must not hold the startup.
    const { syncCloudflareList } = await import("./lib/security/cloudflare.js");
    syncCloudflareList();
    // Cache purge: shared readiness, lease and the queue left by the previous run.
    const { startCloudflarePurge } = await import("./lib/security/cfpurge.js");
    startCloudflarePurge();

    // Audit notification sweeper. After the database is up, so the first pass
    // can requeue whatever the previous run left pending.
    const { initAudit } = await import("./lib/audit/core.js");
    await initAudit();

    // Release records the previous run left mid-moderation
    const { cleanStuckModeration } = await import("./lib/moderation/core.js");
    await cleanStuckModeration();

    // Initialise plugins
    const { initAllPlugins } = await import("./lib/plugins/core.js");
    await initAllPlugins();

    // Show server startup message
    const { serverBanner } = await import("./lib/utils.js");
    console.log(serverBanner());

    // Loud warning when running outside production: NIP-98 / BUD-11 relax
    // their host/created_at/t-tag checks in development mode, so leaving the
    // environment misset on a public server effectively neutralises auth.
    const env = getConfig(null, ["environment"]);
    if (env !== "production") {
        const { logger } = await import("./lib/logger.js");
        logger.warn(`*** ENVIRONMENT="${env}" — AUTH IS RELAXED. Set "environment":"production" in config before exposing this server. ***`);
    }

}

export default startServer;