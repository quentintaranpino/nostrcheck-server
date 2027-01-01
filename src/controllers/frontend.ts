import { Request, Response } from "express";
import fs from "fs";
import { logger } from "../lib/logger.js";
import { createSlots, customBlockHtml, execWithTimeout, markdownToHtml } from "../lib/utils.js";
import { dbMultiSelect, dbSelect, dbUpdate} from "../lib/database/core.js";
import { generateAuthToken, generateOTC, getOffPasswordUser, isPubkeyAllowed, isPubkeyBanned, isPubkeyValid, getPasswordHashes, getPasswordUser, verifyOTC } from "../lib/authorization.js";
import { countPubkeyFiles, generateSitemap, getResource, isAutoLoginEnabled, replaceTokens, setAuthCookie } from "../lib/frontend.js";
import { hextoNpub, npubToHex, parseEventLink } from "../lib/nostr/NIP19.js";
import { findEvent, findEvents } from "../lib/nostr/core.js";
import { NoteOf, buildThread, getParentId, getRootId } from "../lib/nostr/thread.js";
import { sizeText } from "../lib/frontend/size.js";
import { defaultConfig } from "../interfaces/config.js";
import { GUIDES, getGuide, ownGuide } from "../lib/frontend/docs.js";
import { getReady, getReadyBy } from "../lib/readynotes.js";
import { shortNote } from "../lib/frontend/notetext.js";
import { hasAccount, LISTED_ROW, offMessage, PENDING_ROW } from "../lib/accounts.js";
import { quotaSettings } from "../lib/quota.js";
import { blurColor } from "../lib/frontend/blur-color.js";
import { withoutBanned } from "./media.js";
import { DRAWING_POLICY } from "../lib/frontend/csp.js";
import { hasUploadedImage, siteImagesVersion, siteLook } from "../lib/frontend/look.js";
import { getSettingsSection, settingsNav } from "../lib/frontend/admin.js";
import { settingsView } from "../lib/frontend/settings/view.js";
import { dashboardNav, dashboardPageProps, getDashboardSection } from "../lib/frontend/dashboard.js";
import { getUnpaidRegistration, getUsernames } from "../lib/register.js";
import { getLightningAddress } from "../lib/lightning.js";
import { fillLegalText } from "../lib/frontend/legal.js";
import { getClientInfo, isIpAllowed } from "../lib/security/ips.js";
import { configStore, getModules, getConfig, getRelayUrl, getTenants, hasTenantOverride, isModuleEnabled, isPageShown, isOwnHost } from "../lib/config/core.js";
import path from "path";
import { getDomains } from "../lib/domains.js";
import { PUBKEY_REFUSED, isNIP98Valid, signatureProblem } from "../lib/nostr/NIP98.js";
import { DirectoryActivity, sitemapPages } from "../interfaces/frontend.js";
import { readOpenReports } from "../lib/reports.js";
import { lastKnown } from "../lib/lastknown.js";
import { countEventHours, countEventsSince, findNotes, getEventsTotal, isWithdrawn, readConversation, readEvent, readLastActivity, readNotes, readProfiles, readTalkedNotes, readWithdrawn } from "../lib/relay/webevents.js";
import { isSettingsOpen } from "../lib/settings-lock.js";
import { countDoubts, countUnchecked, readDoubts } from "../lib/doubts.js";
import { doubtCards } from "../lib/frontend/doubts.js";
import { isServingFromStore } from "../lib/relay/store/shadow.js";
import { readUsage, usageSince } from "../lib/relay/usage.js";
import { bytesTop, usageApps, usageBars, usageEvents, usageOpen, usageReasons } from "../lib/frontend/usage.js";
import { readVisits, salesOf, topVisits, visitsSince } from "../lib/visits.js";
import { RANGES, accountFormat, chartTop, dayKey, rangeStarts, readRange, uploadsByRange } from "../lib/frontend/account.js";
import { dbCountPendingOverview } from "../lib/admin.js";
import { createNoteFilter } from "../lib/frontend/notefilter.js";
import { initRedis } from "../lib/redis/client.js";
import { getFileUrl } from "../lib/media.js";
import { EventLink, PRIVATE_KINDS, supported_nips, HEX64 } from "../interfaces/nostr.js";
import { Event, Filter, nip19 } from "nostr-tools";
import { registerGauge } from "../lib/diagnostics.js";
import { eventStore } from "../interfaces/relay.js";
import { getBannedWhere, getRelayBans, isRelayHidden } from "../lib/relay/bans.js";

// One loader per key at a time. Stale values keep being served for staleFactor x ttl
// while a single background refresh runs, so a slow query never blocks a request
// and an expired key doesn't fan out into N identical queries.
const homeFeedInflight: Map<string, Promise<any>> = new Map();
// A loader that never settles would pin its key: past this, the slot is freed.
const HOME_FEED_LOADER_TIMEOUT_MS = 120000;

const homeFeedRefresh = <T>(key: string, ttl: number, loader: () => Promise<T>, staleFactor: number): Promise<T> => {
	const running = homeFeedInflight.get(key);
	if (running) return running;
	const job = (async () => {
		try {
			// A failed or timed out load throws: the previous value stays in Redis
			const fresh = await execWithTimeout(loader(), HOME_FEED_LOADER_TIMEOUT_MS);
			try {
				const redis = await initRedis();
				await redis.set(key, JSON.stringify({ v: fresh, t: Date.now() }), { EX: Math.max(ttl * staleFactor, ttl) });
			} catch { /* cache write is best effort */ }
			return fresh;
		} finally {
			homeFeedInflight.delete(key);
		}
	})();
	homeFeedInflight.set(key, job);
	return job;
};

const homeFeedCache = async <T>(key: string, ttl: number, loader: () => Promise<T>, staleFactor: number = 10): Promise<T> => {
	let cached: { v: T, t: number } | null = null;
	try {
		const redis = await initRedis();
		cached = await redis.getJSON<{ v: T, t: number }>(key);
	} catch { cached = null; }
	if (cached && typeof cached === "object" && "t" in cached && "v" in cached) {
		if (Date.now() - Number(cached.t) > ttl * 1000) {
			homeFeedRefresh(key, ttl, loader, staleFactor).catch(() => {});
		}
		return cached.v;
	}
	return homeFeedRefresh(key, ttl, loader, staleFactor);
};

// The LMDB store knows how many it has. Without it, the exact COUNT over the events table
// reads all of it, a minute of disk on a large relay: once an hour, shared by every tenant.
const getActiveEventsTotal = async (): Promise<number> => {
	const known = getEventsTotal();
	if (known != null) return known;
	return homeFeedCache("relay:events:total", 3600, async () => {
		// dbSelect returns "" on error: don't cache that as 0 events. It also returns ""
		// for a numeric 0, so the count comes back as text or an empty relay never loads.
		const total = await dbSelect("SELECT CAST(COUNT(*) AS CHAR) AS c FROM events WHERE active = 1", "c", []);
		if (total === "" || !Number.isFinite(Number(total))) throw new Error("events count failed");
		return Number(total);
	});
};

// Whether who is signed in is an admin, for the pages. Nothing is written for a visitor:
// a session with something in it is a cookie, and visitors get none.
const noteAllowed = async (req: Request): Promise<void> => {
    if (req.session.identifier) req.session.allowed = await isPubkeyAllowed(req.session.identifier);
};

/**
 * Renders the dashboard: its overview or one of its tables.
 * @param req - The request object.
 * @param res - The response object.
 * @param version - API version, for the log line.
 * @param section - "" for the overview, or the slug of a table (see lib/frontend/dashboard.ts).
 * @returns Promise resolving once the page is sent.
 */
const loadDashboardPage = async (req: Request, res: Response, version:string, section: string = ""): Promise<Response | void> => {

    // Check if current module is enabled
	if (!isModuleEnabled("frontend", req.hostname)) {
        logger.info("Attempt to access a non-active module:","frontend","|","IP:", getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	logger.info("GET /api/" + version + "/dashboard", "|", getClientInfo(req).ip);


    const activeModules = getModules(req.hostname,true)
    res.locals.activeModules = activeModules; 

    // General locals
    const page = "dashboard"
    res.locals.version = getConfig(req.hostname, ["version"]);
    res.locals.serverHost = getConfig(req.hostname, ["server", "host"]);
    res.locals.siteName = getConfig(req.hostname, ["appearance", "siteName"]) || res.locals.serverHost;
    res.locals.title = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "title"]));
    res.locals.description = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "description"]));
    res.locals.noindex = getConfig(req.hostname, ["appearance", "pages", page, "noindex"]);
    res.locals.socialImage = getConfig(req.hostname, ["appearance", "pages", page, "socialImage"]) || getConfig(req.hostname, ["appearance", "socialImage"]);

    // Specific locals
    res.locals.settingsMedia = getConfig(req.hostname, ["media"]);

    // Set auth cookie
    setAuthCookie(res, req.cookies.authkey);

    // Check admin privileges. Only for information, never used for authorization
    await noteAllowed(req);

    // The v8 admin shell: the overview, or one table per URL. A table whose
    // module is off doesn't exist on this host.
    const modules = activeModules.map(mod => mod.name);
    const known = getDashboardSection(section);
    if (section != "" && (known == null || !modules.includes(known.module))) return res.redirect("/dashboard");

    // For the confirmation of what an admin does from here.
    res.locals.hasPassword = !!req.session.identifier && (await getPasswordHashes(req.session.identifier)).length > 0;
    const doubtsOn = getConfig(null, ["security", "doubts", "enabled"]) != false;
    res.locals.dashboardProps = dashboardPageProps(
        section,
        { modules, inspector: res.locals.settingsMedia?.mediainspector?.enabled == true, doubts: doubtsOn, lmdb: isServingFromStore() },
        Number(getConfig(null, ["relay", "memoryDays"])) || 0
    );
    if (section == "visits" || section == "usage") {
        const range = readRange(req.query.range);
        res.locals.rangeStart = dayKey(rangeStarts(range, new Date())[0]);
        res.locals.range = range;
        res.locals.ranges = RANGES;
        res.locals.fmt = accountFormat;
        res.locals.topOf = (list: { files: number }[]) => chartTop(Math.max(0, ...list.map(bar => bar.files)));
    }
    if (section == "visits") {
        const { range } = res.locals;
        const now = new Date();
        const [rows, since] = await Promise.all([readVisits(res.locals.rangeStart), visitsSince()]);
        const bars = (kind: string) => uploadsByRange(rows.filter(row => row.kind == kind).map(row => ({ day: row.day, files: row.visits, bytes: 0 })), range, now);
        res.locals.visits = { visitors: bars("visitors"), pages: bars("page"), topPages: topVisits(rows, "page", 15), topSites: topVisits(rows, "from", 15), sales: salesOf(rows), since };
    }
    if (section == "usage") {
        const [rows, since] = await Promise.all([readUsage(res.locals.rangeStart), usageSince()]);
        const bars = (kind: "connections" | "bytes" | "refused") => usageBars(rows, kind, res.locals.range, new Date());
        const apps = usageApps(rows);
        const reasons = usageReasons(rows);
        const events = usageEvents(rows);
        res.locals.usage = {
            open: usageOpen(rows, res.locals.range, new Date()), connections: bars("connections"), data: bars("bytes"), refused: bars("refused"), since,
            apps: apps.slice(0, 20), moreApps: Math.max(0, apps.length - 20), messages: apps.reduce((all, app) => all + app.messages, 0),
            events: events.slice(0, 12), moreEvents: Math.max(0, events.length - 12), allEvents: events.reduce((all, event) => all + event.total, 0),
            reasons: reasons.filter(reason => !reason.normal), normal: reasons.filter(reason => reason.normal),
        };
        res.locals.bytesTop = (list: { files: number }[]) => bytesTop(Math.max(0, ...list.map(bar => bar.files)));
    }
    if (section == "doubts") {
        const [{ run, rows }, unchecked] = await Promise.all([readDoubts(), countUnchecked()]);
        const people = [...new Set(rows.flatMap(row => row.reasons.flatMap(reason => reason.code == "reports" ? reason.people : [])))];
        const profiles = await readProfiles(people);
        res.locals.doubts = { on: doubtsOn, run, unchecked };
        res.locals.dashboardProps = { ...res.locals.dashboardProps, ...doubtCards(rows, profiles) };
        res.locals.fmt = accountFormat;
    }
    // What waits in each place: the reported files, and the ones nobody has reviewed.
    const media = modules.includes("media");
    const [reported, unreviewed, doubts] = await Promise.all([
        media ? lastKnown("open reports", () => readOpenReports().then(open => open.files.size)) : 0,
        media ? lastKnown("pending files", () => dbCountPendingOverview().then(pending => pending.total)) : 0,
        doubtsOn && modules.includes("nostraddress") ? lastKnown("doubts", () => countDoubts().then(found => found.families + found.alone)) : 0,
    ]);
    res.locals.adminNav = dashboardNav(section, modules, { reports: reported, moderation: unreviewed, doubts });
    res.locals.noindex = true;
    res.render("dashboard.ejs", {request: req});
};

// How many files are stored and what they take, in words, for whoever changes where they are kept.
const storedFiles = async (): Promise<string> => {
    const total = await homeFeedCache("settings:files", 600, async () => (await dbMultiSelect(["COUNT(*) AS files", "COALESCE(SUM(filesize), 0) AS bytes"], "mediafiles", "active = '1'", [], true))[0]).catch(() => null);
    const files = Number(total?.files) || 0;
    return files == 0 ? "" : `${files.toLocaleString("en")} ${files == 1 ? "file" : "files"} (${sizeText(Number(total?.bytes) || 0)})`;
};

/**
 * Renders a section of the settings area.
 * @param req - The request object. `?domain=` picks the tenant whose overrides are edited.
 * @param res - The response object.
 * @param version - API version, for the log line.
 * @param section - Slug of the section (see lib/frontend/admin.ts).
 * @returns Promise resolving once the page is sent.
 */
const loadSettingsPage = async (req: Request, res: Response, version: string, section: string): Promise<Response | void> => {

	if (!isModuleEnabled("frontend", req.hostname)) {
        logger.info("Attempt to access a non-active module:", "frontend", "|", "IP:", getClientInfo(req).ip);
        return res.status(403).send({ status: "error", message: "Module is not enabled" });
    }
  
    logger.info("GET /api/" + version + "/settings", "|", getClientInfo(req).ip);
  
    // Only a domain of this server can be edited, and only when each one has its own settings.
    const domains = getConfig(null, ["multiTenancy"]) ? getTenants().map(tenant => tenant.domain) : [];
    const domain = typeof req.query.domain === "string" && domains.includes(req.query.domain) ? req.query.domain : null;
    const availableModules = getConfig(null, ["server", "availableModules"]) || {};

    res.locals.activeModules = getModules(req.hostname, true);

    // General locals
    const page = "settings"
    res.locals.version = getConfig(req.hostname, ["version"]);
    res.locals.serverHost = getConfig(req.hostname, ["server", "host"]);
    res.locals.siteName = getConfig(req.hostname, ["appearance", "siteName"]) || res.locals.serverHost;
    res.locals.baseTitle = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "title"]));
    res.locals.title = `${getSettingsSection(section)?.label} · ${res.locals.baseTitle}`;
    res.locals.description = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "description"]));
    res.locals.socialImage = getConfig(req.hostname, ["appearance", "pages", page, "socialImage"]) || getConfig(req.hostname, ["appearance", "socialImage"]);

    res.locals.noindex = true;
    res.locals.hasPassword = (await getPasswordHashes(req.session.identifier)).length > 0;
    if (!isSettingsOpen(req)) {
        setAuthCookie(res, req.cookies.authkey);
        return res.render("settings-confirm.ejs", { request: req });
    }

    // Every section goes in the page: the side bar switches between them without losing what is being edited.
    res.locals.selectedDomain = domain;
    res.locals.domainsList = domains;
    res.locals.multiTenancy = getConfig(null, ["multiTenancy"]) == true;
    res.locals.currentSection = section;
    res.locals.sections = settingsView({
        domain,
        config: configStore.global,
        read: key => getConfig(domain, key.split(".")),
        // Tells a field with its own value from one that only happens to differ, or to match.
        own: key => domain != null && hasTenantOverride(domain, key.split(".")),
        picturesVersion: siteImagesVersion(domain || ""),
        uploaded: key => hasUploadedImage(key, domain),
        files: await storedFiles(),
    });

    // Set auth cookie
    setAuthCookie(res, req.cookies.authkey);
    await noteAllowed(req);
  
    res.locals.adminNav = settingsNav(section, availableModules, domain);
    res.render("settings.ejs", { request: req });

};

const loadProfilePage = async (req: Request, res: Response, version:string): Promise<Response | void> => {

    // Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`loadProfilePage - Attempt to access ${req.path} with unauthorized IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

    // Check if current module is enabled
	if (!isModuleEnabled("frontend", req.hostname)) {
        logger.info(`loadProfilePage - Attempt to access a non-active module: frontend | IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	logger.debug(`loadProfilePage - GET /api/${version}/profile`, "|", getClientInfo(req).ip);

    // Active modules
    const activeModules = getModules(req.hostname,true)
    res.locals.activeModules = activeModules;

    // General locals
    const page = "profile"
    res.locals.version = getConfig(req.hostname, ["version"]);
    res.locals.serverHost = getConfig(req.hostname, ["server", "host"]);
    res.locals.siteName = getConfig(req.hostname, ["appearance", "siteName"]) || res.locals.serverHost;
    res.locals.title = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "title"]));
    res.locals.description = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "description"]));
    res.locals.noindex = getConfig(req.hostname, ["appearance", "pages", page, "noindex"]);
    res.locals.socialImage = getConfig(req.hostname, ["appearance", "pages", page, "socialImage"]) || getConfig(req.hostname, ["appearance", "socialImage"]);

    // Specific locals
    let identifier = req.params.param1 || req.session.identifier;

    if (!identifier) {
        logger.debug("loadProfilePage - No identifier provided. Redirecting to login page", "|", getClientInfo(req).ip);
        return res.render("register.ejs", {request: req});
    }

    // npub
    if (identifier.startsWith("npub")) {
        identifier = await npubToHex(identifier);
    }

    // username
    if (!identifier.startsWith("npub") && identifier.length != 64) {
        if (identifier.includes("@")) {
            const [username, domain] = identifier.split("@");
            const domains = await getDomains();
            // name@domain: the hex it resolves to is final, no second lookup by username.
            identifier = domain in domains
                ? (await dbMultiSelect(["hex"], "registered", `username = ? and domain = ? and not ${PENDING_ROW}`, [username, domain], true))[0]?.hex
                : undefined;
        } else {
            // A bare name prefers the address on this domain (the same name can exist on each tenant).
            identifier = (await dbMultiSelect(["hex"], "registered", `username = ? and not ${PENDING_ROW} ORDER BY (domain = ?) DESC`, [identifier, req.hostname], true))[0]?.hex;
        }
    }

    // No match, or something that isn't a key → nothing to look up downstream.
    if (!identifier || !/^[0-9a-f]{64}$/i.test(identifier)) {
        logger.debug(`loadProfilePage - No user found for ${req.params.param1 || req.session.identifier}`, "|", getClientInfo(req).ip);
        return loadNotFoundPage(req, res, String(req.params.param1 || ""));
    }

    // User metadata
    const metadata = {
        pubkey: identifier,
        npub: await hextoNpub(identifier),
        hostedFiles: await countPubkeyFiles(identifier),
        usernames: await getUsernames(identifier),
        lud16: await getLightningAddress(identifier)
    }

    // Check admin privileges. Only for information, never used for authorization
    res.locals.profileMeta = metadata;

    await noteAllowed(req);

    // Public identifier (for vanity URL)
    res.locals.publicIdentifier = identifier;
    // The profile is always the public view; the owner manages everything on /account.
    res.locals.isPublic = true;
    res.locals.isOwner = identifier == req.session.identifier;

    // A key without an address here has a profile too: the notes, the viewer and the search link to it.
    const banned = await isPubkeyBanned(identifier);
    const registered = metadata.usernames.length > 0;
    if (!registered && !req.params.param1 && isPageShown("register", req.hostname)) return loadRegisterPage(req,res,version);
    // Whoever moderates has to see who it is; for the rest there is nobody here.
    if (!registered && banned && req.session.allowed != true) return loadNotFoundPage(req, res);
    res.locals.bannedNotice = banned && req.session.allowed == true;
    [res.locals.lastFiles, res.locals.firstNotes] = banned ? [[], []] : await Promise.all([isModuleEnabled("media", req.hostname) ? lastFilesOf(req, identifier) : [], firstNotesOf(identifier, req.hostname)]);

    // What search engines and link previews get: the person's own name, bio and
    // picture from the newest kind 0 this relay holds, and /u/<name> as the address.
    const card = (await profilesFor([identifier])).get(identifier) || { name: "", about: "", picture: "" };
    const names = metadata.usernames as any[];
    const main = names.find(u => u.domain == req.hostname) || names[0];
    const npub = String(metadata.npub || "");
    const address = registered ? `${main.username}@${main.domain}` : `${npub.slice(0, 14)}…${npub.slice(-6)}`;
    const shown = card.name || (registered ? main.username : address);
    // A banned key keeps its page reachable for appeals, but out of search results. Neither do they list keys from elsewhere.
    // And nobody looks for a page with nothing in it: no profile, note or file ever got here.
    if (banned || !registered || (activity != null && !activity.last.has(identifier))) res.locals.noindex = true;
    res.locals.title = `${shown}${shown != address ? ` (${address})` : ""} — ${res.locals.siteName}`;
    res.locals.description = card.about
        || `${shown} on ${res.locals.siteName}: ${registered ? `Nostr address ${address}, ` : ""}${metadata.hostedFiles} hosted files.`;
    if (card.picture) { res.locals.socialImage = card.picture; res.locals.socialCard = "summary"; }
    res.locals.ogType = "profile";
    // In development the browser reaches the server as it typed it (localhost:3000), not as server.host.
    if (getConfig(null, ["environment"]) == "development") res.locals.serverRelay = `ws://${req.get("host")}/relay`;
    res.locals.canonicalPath = `/u/${registered ? encodeURIComponent(main.domain == req.hostname ? main.username : address) : npub}`;
    res.locals.jsonLdExtra = {
        "@type": "ProfilePage",
        "mainEntity": { "@type": "Person", "name": shown, "alternateName": address, ...(card.picture ? { "image": card.picture } : {}), ...(card.about ? { "description": card.about } : {}) },
    };

    // Set auth cookie
    setAuthCookie(res, req.cookies.authkey);


    return res.render("profile.ejs", {request: req});
};

// Other relays are asked for a few notes at once, and what they say, also that they don't have it, is kept two minutes.
const farNoteSlots = createSlots(8);
const FAR_NOTE_SECONDS = 120;
const FAR_NOTE_MAX_BYTES = 256 * 1024;
const findFarNote = (link: EventLink): Promise<Event | null> => homeFeedCache(`note:far:${JSON.stringify(link.filter)}`, FAR_NOTE_SECONDS, async () => {
    if (!await farNoteSlots.acquire(2000)) throw new Error("too many notes being looked for");
    try {
        const event = await findEvent(link.filter, link.relays);
        if (!event || Buffer.byteLength(JSON.stringify(event)) > FAR_NOTE_MAX_BYTES) return null;
        return { id: event.id, pubkey: event.pubkey, created_at: event.created_at, kind: event.kind, tags: event.tags, content: event.content, sig: event.sig };
    } finally {
        farNoteSlots.release();
    }
}, 1);

// The ids of a link that names one event.
const readyNote = async (link: EventLink): Promise<Event | null> => link.filter.ids?.length == 1 ? (await getReady(link.filter.ids)).find(event => event.id == link.filter.ids?.[0]) ?? null : null;

/**
 * Finds the event of a link: on this relay or, when it isn't here, on others.
 * @returns The event and whether it came from another relay; null when nobody has it, or when it can't be shown.
 */
const findNote = async (link: EventLink, host: string): Promise<{ event: Event, far: boolean } | null> => {
    if (link.filter.kinds?.some(kind => PRIVATE_KINDS.has(kind))) return null;
    const shown = isModuleEnabled("relay", host) ? getPublicNotes(host) : null;
    const own = shown ? await readEvent(link.filter, { ...getRelayBans(), ...shown }) : null;
    const event = own ?? await readyNote(link) ?? await findFarNote(link).catch(error => { logger.debug(`findNote - ${error}`); return null; });
    if (!event || PRIVATE_KINDS.has(event.kind) || await isPubkeyBanned(event.pubkey)) return null;
    if (isRelayHidden(event) || eventStore.pendingDelete.has(event.id) || (!own && await isWithdrawn(event))) return null;
    const expiration = event.tags.find(tag => tag[0] == "expiration")?.[1];
    if (expiration != undefined && Number(expiration) < Date.now() / 1000) return null;
    return { event, far: !own };
};

const isExpired = (note: Pick<Event, "tags">): boolean => Number(note.tags.find(tag => tag[0] == "expiration")?.[1]) < Date.now() / 1000;

const FIRST_NOTES = 30;
const THREAD_NOTES = 300;
const THREAD_SHOWN = 100;
const THREAD_FAR_MAX = 150;

/**
 * The conversation of a note, ready to print.
 * @param far - Also with what other relays have. It takes a few seconds.
 */
const readThread = async (event: Event, host: string, far: boolean) => {
    const [root, parent] = [getRootId(event), getParentId(event)];
    const ids = [...new Set([root, parent])].filter(id => id != "" && id != event.id);
    const starts = [...new Set([event.id, root])].filter(id => id != "");
    const filters: Filter[] = [
        ...(ids.length > 0 ? [{ ids, kinds: [1, 20, 1111, 30023], limit: ids.length }] : []),
        ...starts.map(id => ({ kinds: [1, 1111], "#e": [id], limit: THREAD_NOTES })),
        { kinds: [1111], "#E": starts, limit: THREAD_NOTES },
    ];
    const shown = isModuleEnabled("relay", host) ? getPublicNotes(host) : null;
    const own = shown ? await readConversation(filters, THREAD_NOTES * 2, { ...getRelayBans(), ...shown }) : [];
    const notes = new Map<string, NoteOf>(own.map(note => [note.id, note]));

    // The ones brought ahead of time are here already. The rest, only when there is time to ask.
    const add = async (events: Event[]): Promise<void> => {
        const fresh = events.filter(note => !notes.has(note.id)).slice(0, THREAD_FAR_MAX);
        const gone = await readWithdrawn(fresh);
        for (const note of fresh) if (!gone.has(note.id)) notes.set(note.id, note);
    };
    await add(await getReady([...new Set([...starts, ...ids])]));

    if (far) {
        const hints = event.tags.filter(tag => tag[0] == "e" && /^wss:\/\//.test(tag[2] || "")).map(tag => tag[2]);
        const others = await homeFeedCache(`note:thread:${event.id}`, FAR_NOTE_SECONDS, async () => {
            if (!await farNoteSlots.acquire(2000)) throw new Error("too many notes being looked for");
            try {
                return (await findEvents(filters, hints)).filter(note => note.content.length <= FAR_NOTE_MAX_BYTES / 8).slice(0, THREAD_NOTES)
                    .map(({ id, pubkey, kind, created_at, tags, content, sig }) => ({ id, pubkey, kind, created_at, tags: tags.slice(0, 100), content, sig }));
            } finally {
                farNoteSlots.release();
            }
        }, 1).catch(error => { logger.debug(`readThread - ${error}`); return [] as Event[]; });
        await add(others);
    }

    const authors = [...new Set([...notes.values()].map(note => note.pubkey))];
    const banned = new Set((await Promise.all(authors.map(async pubkey => await isPubkeyBanned(pubkey) ? pubkey : ""))).filter(Boolean));
    const isShown = createNoteFilter(getConfig(host, ["relay", "feedHiddenTags"]), true);
    const thread = buildThread(event, [...notes.values()].filter(note => !banned.has(note.pubkey) && isShown(note) && !isRelayHidden(note as Event)
        && !eventStore.pendingDelete.has(note.id) && !isExpired(note)));
    const down = thread.down.slice(0, THREAD_SHOWN);

    const profiles = await profilesFor([...thread.up, ...down.map(row => row.note)].flatMap(note => note ? [note.pubkey] : []));
    const card = (note: NoteOf) => ({
        id: note.id, pubkey: note.pubkey, created_at: note.created_at, own: note.pubkey == event.pubkey,
        name: profiles.get(note.pubkey)?.name || "", picture: profiles.get(note.pubkey)?.picture || "",
        title: note.kind == 30023 ? String(note.tags.find(tag => tag[0] == "title")?.[1] ?? "") : "",
        ...shortNote(note.content),
    });
    return { up: thread.up.map(note => note && card(note)), down: down.map(row => ({ ...card(row.note), depth: row.depth, rails: row.rails, opens: row.opens })), total: thread.down.length, waits: !far };
};

/**
 * The conversation of a note with what other relays have, as a piece of its page: /n/<link>/thread.
 * With ?own=1 only what this server has, also what it brought ahead of time.
 */
const getNoteThread = async (req: Request, res: Response): Promise<Response | void> => {

    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) return res.status(403).send({ status: "error", message: reqInfo.comments });
    if (!isModuleEnabled("frontend", req.hostname)) return res.status(403).send({ status: "error", message: "Module is not enabled" });

    const link = parseEventLink(String(req.params.param1 || ""));
    const found = link ? await findNote(link, req.hostname) : null;
    if (!found) return res.status(404).send({ status: "error", message: "Note not found" });

    res.setHeader("X-Robots-Tag", "noindex");
    return res.render("components/thread.ejs", { request: req, part: "all", thread: await readThread(found.event, req.hostname, req.query.own != "1") });
};

/** The newest notes of somebody, for their page to start with. Theirs here and the ones brought ahead of time. */
const firstNotesOf = async (pubkey: string, host: string): Promise<Event[]> => {
    const shown = isModuleEnabled("relay", host) ? getPublicNotes(host) : null;
    const own = shown ? await readConversation([{ kinds: [1], authors: [pubkey], limit: FIRST_NOTES }], FIRST_NOTES, { ...getRelayBans(), ...shown }) : [];
    const known = new Set(own.map(note => note.id));
    const others = (await getReadyBy(pubkey)).filter(note => !known.has(note.id));
    const gone = await readWithdrawn(others);
    return [...own, ...others.filter(note => !gone.has(note.id))]
        .filter(note => !isRelayHidden(note) && !eventStore.pendingDelete.has(note.id) && !isExpired(note) && note.content.length <= FAR_NOTE_MAX_BYTES / 8)
        .sort((a, b) => b.created_at - a.created_at).slice(0, FIRST_NOTES)
        .map(({ id, pubkey, kind, created_at, tags, content }) => ({ id, pubkey, kind, created_at, tags: tags.slice(0, 100), content }) as Event);
};

/**
 * Renders the page of one note, /n/<note1, nevent1, naddr1 or hex>.
 */
const loadNotePage = async (req: Request, res: Response, version: string): Promise<Response | void> => {

    // Check if the request IP is allowed
    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        logger.info(`loadNotePage - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": reqInfo.comments});
    }

    // Check if current module is enabled
    if (!isModuleEnabled("frontend", req.hostname)) {
        logger.info(`loadNotePage - Attempt to access a non-active module: frontend | IP:`, reqInfo.ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    logger.debug(`loadNotePage - GET /n | ${version}`, "|", reqInfo.ip);

    const link = parseEventLink(String(req.params.param1 || ""));
    const found = link ? await findNote(link, req.hostname) : null;
    if (!found) {
        res.locals.lostNote = true;
        return loadNotFoundPage(req, res);
    }
    const { event, far } = found;
    if (event.kind == 0) return res.redirect(`/u/${event.pubkey}`);

    await noteAllowed(req);

    const [thread, author, usernames, npub] = await Promise.all([readThread(event, req.hostname, false), profilesFor([event.pubkey]).then(profiles => profiles.get(event.pubkey)), getUsernames(event.pubkey), hextoNpub(event.pubkey)]);
    const tag = (name: string): string => String(event.tags.find(t => t[0] == name)?.[1] ?? "");
    const isShown = createNoteFilter(getConfig(req.hostname, ["relay", "feedHiddenTags"]), true);
    const address = event.kind >= 30000 && event.kind < 40000 ? nip19.naddrEncode({ kind: event.kind, pubkey: event.pubkey, identifier: tag("d") }) : "";
    const ownRelay = !far ? [getRelayUrl(req.hostname)] : [];

    res.locals.activeModules = getModules(req.hostname, true);
    res.locals.version = getConfig(req.hostname, ["version"]);
    res.locals.serverHost = getConfig(req.hostname, ["server", "host"]);
    res.locals.siteName = getConfig(req.hostname, ["appearance", "siteName"]) || res.locals.serverHost;
    res.locals.note = {
        event, far, npub,
        name: author?.name || (usernames as any[])[0]?.username || "",
        picture: author?.picture || "",
        title: event.kind == 30023 ? tag("title") : "",
        // Nobody looked at it here, or its author says to be careful: its pictures wait for a click.
        ask: far || !isShown(event),
        noteId: nip19.noteEncode(event.id),
        link: address || nip19.neventEncode({ id: event.id, author: event.pubkey, relays: ownRelay }),
        thread,
    };

    const shownName = res.locals.note.name || `${npub.slice(0, 12)}…${npub.slice(-6)}`;
    const text = (res.locals.note.title || event.content).replace(/https?:\/\/\S+|nostr:\S+/g, " ").replace(/\s+/g, " ").trim();
    const cut = (value: string, max: number): string => value.length > max ? value.slice(0, max).replace(/\s+\S*$/, "") + "…" : value;
    res.locals.title = `${shownName}${text && isShown(event) ? `: ${cut(text, 70)}` : ""} — ${res.locals.siteName}`;
    res.locals.description = isShown(event) && text ? cut(text, 200) : `A note by ${shownName} on Nostr.`;
    res.locals.ogType = "article";
    res.locals.canonicalPath = `/n/${address || res.locals.note.noteId}`;
    // Search engines get the notes of the people of this server, and nobody else's.
    res.locals.noindex = far || !isShown(event) || (usernames as any[]).length == 0;

    // Set auth cookie
    setAuthCookie(res, req.cookies.authkey);

    return res.render("note.ejs", { request: req });
};

/**
 * The 404 for people: a page nobody serves, or a profile nobody has.
 * @param lostName - The name that was looked up, for a profile.
 */
const loadNotFoundPage = (req: Request, res: Response, lostName: string = ""): void => {
    res.locals.activeModules = getModules(req.hostname, true);
    res.locals.version = getConfig(req.hostname, ["version"]);
    res.locals.serverHost = getConfig(req.hostname, ["server", "host"]);
    res.locals.siteName = getConfig(req.hostname, ["appearance", "siteName"]) || res.locals.serverHost;
    res.locals.title = `Not found — ${res.locals.siteName}`;
    res.locals.noindex = true;
    res.locals.lostName = lostName.slice(0, 100);
    res.status(404).render("not-found.ejs", { request: req });
};

const loadMdPage = async (req: Request, res: Response, mdFileName : string, version:string): Promise<Response | void> => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`loadTosPage - Attempt to access ${req.path} with unauthorized IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

    // Check if current module is enabled
	if (!isModuleEnabled("frontend", req.hostname)) {
        logger.info(`loadTosPage - Attempt to access a non-active module: frontend | IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	logger.info(`loadTosPage - GET /api/${version}/${mdFileName}`, "|", getClientInfo(req).ip);

    // Active modules
    const activeModules = getModules(req.hostname,true);
    res.locals.activeModules = activeModules;

    // General locals
    const page = mdFileName.replace(/FilePath$/, ""); 
    res.locals.version = getConfig(req.hostname, ["version"]);
    res.locals.serverHost = getConfig(req.hostname, ["server", "host"]);
    res.locals.siteName = getConfig(req.hostname, ["appearance", "siteName"]) || res.locals.serverHost;
    res.locals.title = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "title"]));
    res.locals.description = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "description"]));
    res.locals.noindex = getConfig(req.hostname, ["appearance", "pages", page, "noindex"]);
    res.locals.socialImage = getConfig(req.hostname, ["appearance", "pages", page, "socialImage"]) || getConfig(req.hostname, ["appearance", "socialImage"]);

    let mdFile : string = "";
    try{
        mdFile = fs.readFileSync(getConfig(req.hostname, ["server", mdFileName])).toString();

        // Host, contact and legal details
        mdFile = fillLegalText(mdFile, getConfig(req.hostname, ["server", "host"]), getConfig(req.hostname, ["server", "pubkey"]), getConfig(req.hostname, ["server", "legal"]));

        mdFile = markdownToHtml(mdFile);
        
    }catch(e){
        logger.error(`load - Failed to read markdown file: ${mdFileName}`, "|", getClientInfo(req).ip);
        mdFile = `Failed to read markdown file ${mdFileName}`;
    }

    // Set auth cookie
    setAuthCookie(res, req.cookies.authkey);

    // Check admin privileges. Only for information, never used for authorization
    await noteAllowed(req);
    
    res.render(mdFileName.split("FilePath")[0], {request: req, md: mdFile });
};

// Where the app of a bunker finds us. Ours when it takes what anybody sends, one that is known,
// and the one that wakes up Clave, as an iPhone puts the apps to sleep.
const bunkerRelays = (host: string): string[] => {
    const open = isModuleEnabled("relay", host) && !["auth_required", "restricted_writes", "payment_required"].some(rule => getConfig(host, ["relay", "limitation", rule]) == true);
    return [...(open ? [getRelayUrl(host)] : []), "wss://relay.primal.net", "wss://relay.powr.build"];
};

const loadLoginPage = async (req: Request, res: Response, version:string): Promise<Response | void>  => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`loadLoginPage - Attempt to access ${req.path} with unauthorized IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

    // Check if current module is enabled
	if (!isModuleEnabled("frontend", req.hostname)) {
        logger.info(`loadLoginPage - Attempt to access a non-active module: frontend | IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	logger.info(`loadLoginPage - GET /api/${version}/login`, "|", getClientInfo(req).ip);

    // Active modules
    const activeModules = getModules(req.hostname,true);
    res.locals.activeModules = activeModules; 

    // General locals
    const page = "login"
    res.locals.version = getConfig(req.hostname, ["version"]);
    res.locals.serverHost = getConfig(req.hostname, ["server", "host"]);
    res.locals.siteName = getConfig(req.hostname, ["appearance", "siteName"]) || res.locals.serverHost;
    res.locals.title = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "title"]));
    res.locals.description = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "description"]));
    res.locals.noindex = getConfig(req.hostname, ["appearance", "pages", page, "noindex"]);
    res.locals.socialImage = getConfig(req.hostname, ["appearance", "pages", page, "socialImage"]) || getConfig(req.hostname, ["appearance", "socialImage"]);

    // Set auth cookie
    setAuthCookie(res, req.cookies.authkey);

    // Check admin privileges. Only for information, never used for authorization
    await noteAllowed(req);

    res.locals.bunkerRelays = bunkerRelays(req.hostname);

    res.render("login.ejs", {request: req});
};

const loadHomePage = async (req: Request, res: Response, version:string): Promise<Response | void>  => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`loadIndexPage - Attempt to access ${req.path} with unauthorized IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

    // Check if current module is enabled
	if (!isModuleEnabled("frontend", req.hostname)) {
        logger.info(`loadIndexPage - Attempt to access a non-active module: frontend | IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	logger.info(`loadIndexPage - GET /api/${version}/index`, "|", getClientInfo(req).ip);

    // Active modules
    const activeModules = getModules(req.hostname,true);
    res.locals.activeModules = activeModules; 

    // General locals
    const page = "home"
    res.locals.version = getConfig(req.hostname, ["version"]);
    res.locals.serverHost = getConfig(req.hostname, ["server", "host"]);
    res.locals.siteName = getConfig(req.hostname, ["appearance", "siteName"]) || res.locals.serverHost;
    res.locals.title = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "title"]));
    res.locals.description = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "description"]) || "");
    res.locals.noindex = getConfig(req.hostname, ["appearance", "pages", page, "noindex"]);
    res.locals.socialImage = getConfig(req.hostname, ["appearance", "pages", page, "socialImage"]) || getConfig(req.hostname, ["appearance", "socialImage"]);

    // Specific page locals
    res.locals.pageTitle = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "pageTitle"]));
    res.locals.pageSubtitle = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "pageSubtitle"]));
    res.locals.serverPubkey = await hextoNpub(getConfig(req.hostname, ["server", "pubkey"]));

    // Beside the title: the network drawing, the image of the site or nothing. Without an image yet, the drawing.
    const { look } = siteLook(req.hostname);
    const cover = look.homeCover;
    const coverFile = cover == "image" ? await getResource(getConfig("", ["multiTenancy"]) ? req.hostname : "", "appearance-home-cover.webp") : null;
    res.locals.homeCover = cover == "image" && coverFile == null ? "network" : cover;

    // Narrative paragraph rendered under the hero subtitle. Optional
    res.locals.intro = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "intro"]) || "");

    // Guest dashboard data, per-section Redis cache.
    const hostKey = req.hostname || "default";
    const mediaEnabled = isModuleEnabled("media", req.hostname);
    const relayEnabled = isModuleEnabled("relay", req.hostname);
    const registerEnabled = isModuleEnabled("register", req.hostname);

    // Only what the site shows is looked for.
    const [stats, recentMedia, recentUsers, recentNotes, hours] = await Promise.all([
        homeFeedCache(`home:${hostKey}:stats`, 120, async () => {
            const users = registerEnabled
                ? Number(await dbSelect("SELECT COUNT(*) AS c FROM registered WHERE active = 1", "c", []) || 0)
                : 0;
            const files = mediaEnabled
                ? Number(await dbSelect("SELECT COUNT(*) AS c FROM mediafiles WHERE active = 1 AND visibility = 1", "c", []) || 0)
                : 0;
            const bytes = mediaEnabled
                ? Number(await dbSelect("SELECT COALESCE(SUM(filesize), 0) AS s FROM mediafiles WHERE active = 1 AND visibility = 1", "s", []) || 0)
                : 0;
            const eventsTotal = relayEnabled
                ? await getActiveEventsTotal()
                : 0;
            return { users, files, bytes, eventsTotal };
        }),
        mediaEnabled && look.homeSections.includes("files") ? recentPublicMedia(req) : Promise.resolve([]),
        registerEnabled && look.homeSections.includes("people") ? homeFeedCache(`home:${hostKey}:users`, 120, async () => {
            const rows = await dbMultiSelect(
                ["username", "domain", "hex"],
                "registered",
                `${LISTED_ROW} ORDER BY id DESC LIMIT 12`,
                [], false);
            const profiles = relayEnabled ? await profilesFor(rows.map((r: any) => String(r.hex || ""))) : new Map();
            return rows.map((r: any) => {
                const p = profiles.get(r.hex);
                return { ...r, name: p?.name || "", picture: p?.picture || "", hasProfile: !!p };
            });
        }) : Promise.resolve([]),
        relayEnabled && look.homeSections.includes("notes") ? homeFeedCache(`home:${hostKey}:notes`, 30, async () => {
            // Same shape as the relay feed so the event modal gets `id`, `kind` and `tags`
            // for the metadata chips (otherwise the popup looks bare when opened from home).
            // Restricted to kind 1 — the home preview shows short notes, not long-form.
            const notes = await fetchRelayNotes(req.hostname, null, 8, 30, [1]);
            const profiles = await profilesFor(notes.map((n: any) => String(n.pubkey || "")));
            return notes.map((n: any) => {
                const p = profiles.get(n.pubkey);
                return { ...n, authorName: p?.name || "", authorPicture: p?.picture || "" };
            });
        }) : Promise.resolve([]),
        relayEnabled && look.homeSections.includes("relay") ? relayHours() : Promise.resolve([]),
    ]);

    res.locals.homeStats = stats;
    res.locals.homeMedia = recentMedia;
    res.locals.homeSections = look.homeSections;
    const blockText = String(getConfig(req.hostname, ["appearance", "homeBlockText"]) || "").trim();
    res.locals.homeBlock = look.homeSections.includes("custom") && blockText != "" ? customBlockHtml(blockText, String(getConfig(req.hostname, ["appearance", "homeBlockLayout"]) || "")) : "";
    res.locals.homePopular = look.homeSections.includes("popular") && isModuleEnabled("media", req.hostname) ? await popularPublicMedia(req) : [];
    res.locals.homeHours = hours;
    res.locals.homeUsers = recentUsers;
    res.locals.homeNotes = visibleNotes(recentNotes, req.hostname);
    const lightningEnabled = isModuleEnabled("payments", req.hostname);
    res.locals.homeFlags = { media: mediaEnabled, relay: relayEnabled, register: registerEnabled, address: registerEnabled && isModuleEnabled("nostraddress", req.hostname), lightning: lightningEnabled };

    // Connectable endpoints (relay WS, NIP-96 upload, Blossom CDN) for power
    // users to paste into their Nostr client. Shown with copy buttons.
    const useCDNPrefix = getConfig(req.hostname, ["media", "useCDNPrefix"]);
    res.locals.homeEndpoints = {
        relay: relayEnabled ? getRelayUrl(req.hostname) : null,
        nip96: mediaEnabled ? `https://${req.hostname}/.well-known/nostr/nip96.json` : null,
        blossom: mediaEnabled ? (useCDNPrefix ? `https://cdn.${req.hostname}` : `https://${req.hostname}`) : null,
    };

    // Set auth cookie
    setAuthCookie(res, req.cookies.authkey);

    // Check admin privileges. Only for information, never used for authorization
    await noteAllowed(req);

    res.render(page +".ejs", {request: req});
};

const loadDocsPage = async (req: Request, res: Response, version: string): Promise<Response | void> => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`loadDocsPage - Attempt to access ${req.path} with unauthorized IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

    // Check if current module is enabled
    if (!isModuleEnabled("frontend", req.hostname)) {
        logger.info(`loadDocsPage - Attempt to access a non-active module: frontend | IP:`, getClientInfo(req).ip);
        return res.status(403).send({ "status": "error", "message": "Module is not enabled" });
    }

    // With its page off it is still there for the admins: the settings link to it.
    await noteAllowed(req);
    if (!isPageShown("docs", req.hostname) && req.session.allowed != true) return loadNotFoundPage(req, res);

    const guide = req.params.guide ? await getGuide(req.params.guide) : null;
    if (req.params.guide && !guide) return loadNotFoundPage(req, res);

    logger.info(`loadDocsPage - GET /api/${version}/docs`, "|", getClientInfo(req).ip);

    // Active modules
    const activeModules = getModules(req.hostname,true);
    res.locals.activeModules = activeModules; 

    // General locals
    const page = "docs"
    res.locals.version = getConfig(req.hostname, ["version"]);
    res.locals.serverHost = getConfig(req.hostname, ["server", "host"]);
    res.locals.siteName = getConfig(req.hostname, ["appearance", "siteName"]) || res.locals.serverHost;
    res.locals.title = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "title"]));
    res.locals.description = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "description"]));
    res.locals.noindex = getConfig(req.hostname, ["appearance", "pages", page, "noindex"]);
    res.locals.socialImage = getConfig(req.hostname, ["appearance", "pages", page, "socialImage"]) || getConfig(req.hostname, ["appearance", "socialImage"]);

    res.locals.docsGuides = GUIDES;
    if (guide) {
        // About this server, while it takes registrations.
        const own = guide.own == true && isModuleEnabled("register", req.hostname);
        res.locals.guide = own ? ownGuide(guide, res.locals.serverHost) : guide;
        res.locals.title = `${guide.label} — ${res.locals.siteName}`;
        // The same on every server: search engines have it from the repository.
        if (!own) res.locals.noindex = true;
        else res.locals.description = `Register Nostr addresses on ${res.locals.serverHost} from your own app, in three requests.`;
        setAuthCookie(res, req.cookies.authkey);
        return res.render("guide.ejs", { request: req });
    }

    // Specific locals
    res.locals.serverPubkey = await hextoNpub(getConfig(req.hostname, ["server", "pubkey"]));

    const docsMediaEnabled = isModuleEnabled("media", req.hostname);
    const docsRelayEnabled = isModuleEnabled("relay", req.hostname);
    const docsRegisterEnabled = isModuleEnabled("register", req.hostname);
    const docsNostraddressEnabled = isModuleEnabled("nostraddress", req.hostname);
    const docsUseCDNPrefix = getConfig(req.hostname, ["media", "useCDNPrefix"]);

    res.locals.docsEndpoints = {
        relay: docsRelayEnabled ? getRelayUrl(req.hostname) : null,
        nip96: docsMediaEnabled ? `https://${req.hostname}/.well-known/nostr/nip96.json` : null,
        blossom: docsMediaEnabled ? (docsUseCDNPrefix ? `https://cdn.${req.hostname}` : `https://${req.hostname}`) : null,
        nip05: docsNostraddressEnabled ? `https://${req.hostname}/.well-known/nostr.json` : null,
    };

    // NIPs and BUDs with short human descriptions for the documentation page.
    // Order kept stable for the chip grid.
    const nipDescriptions: Record<number, string> = {
        1: "Basic protocol flow",
        2: "Follow lists",
        4: "Encrypted DMs (deprecated, see NIP-17)",
        5: "Mapping Nostr keys to DNS identifiers (name@server)",
        9: "Event deletion",
        11: "Relay information document",
        13: "Proof of work",
        14: "Subject tag in text events",
        17: "Private direct messages, served only to their recipients",
        40: "Expiration timestamp",
        42: "Auth on relays",
        43: "Relay access and membership",
        44: "Encrypted payloads (v2)",
        45: "Event counts",
        47: "Nostr Wallet Connect",
        48: "Bridged events",
        50: "Search filter",
        56: "Reports",
        59: "Gift wrap",
        62: "Request to vanish",
        65: "Relay list metadata",
        67: "EOSE completeness hint",
        70: "Protected events",
        73: "External content IDs",
        77: "Negentropy syncing",
        78: "Application-specific data",
        86: "Relay management API",
        94: "File metadata",
        96: "HTTP file storage integration (deprecated, see Blossom)",
        98: "HTTP auth",
    };
    const budDescriptions: Record<string, string> = {
        "01": "Server requirements and blob retrieval",
        "02": "Blob upload and blob descriptor",
        "04": "Mirror blobs from another server (unrecommended)",
        "05": "Media optimization",
        "06": "Upload requirements",
        "07": "Paid uploads (Lightning)",
        "08": "NIP-94 tags in blob descriptors",
        "09": "Blob reports",
        "11": "Nostr authorization (kind 24242)",
        "12": "Blob list and delete",
        "13": "Upload and mirror by hash path",
    };
    res.locals.docsNips = supported_nips.map(n => ({ num: n, label: String(n).padStart(2, "0"), desc: nipDescriptions[n] || "" }));
    res.locals.docsBuds = ["01", "02", "04", "05", "06", "07", "08", "09", "11", "12", "13"].map(b => ({ num: b, desc: budDescriptions[b] || "" }));
    res.locals.docsLightning = isModuleEnabled("payments", req.hostname) || isModuleEnabled("lightning", req.hostname);
    res.locals.docsMediaEnabled = docsMediaEnabled;
    res.locals.docsRelayEnabled = docsRelayEnabled;
    res.locals.docsRegisterEnabled = docsRegisterEnabled;

    // Set auth cookie
    setAuthCookie(res, req.cookies.authkey);

    // Pass the data to the template using res.locals
    res.render("documentation.ejs", { request: req });
};

const loadGalleryPage = async (req: Request, res: Response, version:string): Promise<Response | void>  => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`loadGalleryPage - Attempt to access ${req.path} with unauthorized IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

    // Check if current module is enabled
	if (!isModuleEnabled("frontend", req.hostname)) {
        logger.info(`loadGalleryPage - Attempt to access a non-active module: frontend | IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	if (!isPageShown("gallery", req.hostname)) return loadNotFoundPage(req, res);

	logger.info(`loadGalleryPage - GET /api/${version}/gallery`, "|", getClientInfo(req).ip);

    // Active modules
    const activeModules = getModules(req.hostname,true);
    res.locals.activeModules = activeModules; 

    // General locals
    const page = "gallery"
    res.locals.version = getConfig(req.hostname, ["version"]);
    res.locals.serverHost = getConfig(req.hostname, ["server", "host"]);
    res.locals.siteName = getConfig(req.hostname, ["appearance", "siteName"]) || res.locals.serverHost;
    res.locals.title = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "title"]));
    res.locals.description = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "description"]));
    res.locals.noindex = getConfig(req.hostname, ["appearance", "pages", page, "noindex"]);
    res.locals.socialImage = getConfig(req.hostname, ["appearance", "pages", page, "socialImage"]) || getConfig(req.hostname, ["appearance", "socialImage"]);

    // Set auth cookie
    setAuthCookie(res, req.cookies.authkey);

    // Check admin privileges. Only for information, never used for authorization
    await noteAllowed(req);

    res.locals.gallery = isModuleEnabled("media", req.hostname) ? await firstPublicFiles(req) : { files: [], next: null };

    res.render("gallery.ejs", {request: req});
};

// One page of the public directory, rendered on the server: 48 users, newest
// first, optionally narrowed by domain and by a search on the username (or an
// exact pubkey, hex or npub). The profile comes from the newest kind 0 on this
// relay when there is one; the page fills the rest in from other relays.
// Old installs keep these columns in latin1, and that can't be compared with every alphabet.
const asText = (column: string): string => `CONVERT(${column} USING utf8mb4)`;

const DIRECTORY_PAGE_SIZE = 48;
// What a card shows from a kind 0, cleaned: text stays text, the picture has
// to be a plain http(s) URL.
const profileCard = (content: unknown): { name: string, about: string, picture: string, zaps: boolean } => {
	let profile: any = {};
	try { profile = typeof content === "string" && content ? JSON.parse(content) : {}; } catch { profile = {}; }
	if (!profile || typeof profile !== "object") profile = {};
	const text = (value: unknown, max: number) => typeof value === "string" ? value.replace(/(\p{M}{3})\p{M}+/gu, "$1").replace(/\s+/g, " ").trim().slice(0, max) : "";
	const picture = typeof profile.picture === "string" && /^https?:\/\/[^\s"'<>]+$/i.test(profile.picture) ? profile.picture : "";
	return { name: text(profile.display_name, 64) || text(profile.name, 64), about: text(profile.about, 160), picture, zaps: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text(profile.lud16, 120)) };
};

// Newest kind 0 this relay holds for each pubkey, in one query.
const profilesFor = async (hexes: string[]): Promise<Map<string, ReturnType<typeof profileCard>>> =>
	new Map([...await readProfiles(hexes)].map(([pubkey, content]) => [pubkey, profileCard(content)]));

// When something of each registered key last got here (a note, a repost, a reaction, its profile
// or its follows, a public file), and how many public files it has. Worked out for everyone at
// once every half an hour.
const ACTIVITY_MS = 30 * 60 * 1000;
const ACTIVITY_KINDS = [0, 1, 3, 6, 7];
let activity: DirectoryActivity | null = null;
let activityAt = 0;
let activityRunning: Promise<void> | null = null;
const refreshActivity = async (): Promise<void> => {
	const now = Math.floor(Date.now() / 1000);
	const [notes, uploads] = await Promise.all([
		readLastActivity(ACTIVITY_KINDS, now),
		dbMultiSelect(["pubkey", "COUNT(*) AS files", "UNIX_TIMESTAMP(MAX(date)) AS last"], "mediafiles", "active = '1' AND visibility = '1' AND checked = '1' AND nsfw = '0' GROUP BY pubkey", [], false),
	]);
	const fresh: DirectoryActivity = { last: notes, files: new Map() };
	for (const row of uploads) {
		const hex = String(row.pubkey);
		fresh.files.set(hex, Number(row.files));
		fresh.last.set(hex, Math.max(fresh.last.get(hex) || 0, Number(row.last) || 0));
	}
	activity = fresh;
	activityAt = Date.now();
};
// Never holds the page for long: without it yet, the list shows without these columns.
const getActivity = async (): Promise<DirectoryActivity | null> => {
	if (Date.now() - activityAt > ACTIVITY_MS && !activityRunning) {
		activityRunning = refreshActivity().catch(error => { logger.error(`refreshActivity - ${error}`); }).finally(() => { activityRunning = null; });
	}
	if (!activity && activityRunning) await Promise.race([activityRunning, new Promise(resolve => setTimeout(resolve, 1500))]);
	return activity;
};

const getDirectoryPage = async (req: Request) => {

	const domains = (await dbMultiSelect(["DISTINCT domain"], "registered", `${LISTED_ROW} ORDER BY domain`, [], false))
		.map((row: any) => String(row.domain || "")).filter(Boolean);

	const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 64) : "";
	const domain = typeof req.query.domain === "string" && domains.includes(req.query.domain) ? req.query.domain : "";
	const page = Math.max(1, Math.min(10000, Math.floor(Number(req.query.page)) || 1));

	const where: string[] = [LISTED_ROW];
	const params: string[] = [];
	if (domain) { where.push("domain = ?"); params.push(domain); }
	if (q) {
		let hex = /^[a-f0-9]{64}$/i.test(q) ? q.toLowerCase() : "";
		if (!hex && q.startsWith("npub1")) hex = await npubToHex(q);
		if (hex) { where.push("hex = ?"); params.push(hex); }
		else { where.push(`${asText("username")} LIKE ?`); params.push(`%${q.replace(/[%_\\]/g, c => "\\" + c)}%`); }
	}

	const total = Number(await dbSelect(`SELECT COUNT(*) AS c FROM registered WHERE ${where.join(" AND ")}`, "c", params) || 0);
	const pages = Math.max(1, Math.ceil(total / DIRECTORY_PAGE_SIZE));
	const current = Math.min(page, pages);

	const active = await getActivity();
	const { directoryLayout: layout, directoryOrder: goesFirst } = siteLook(req.hostname).look;
	const choose = goesFirst == "choose";
	const first = goesFirst == "choose" ? "active" : goesFirst;
	const asked = choose && (req.query.sort === "new" || req.query.sort === "active") ? req.query.sort : first;
	const sort = active ? asked : "new";
	const offset = (current - 1) * DIRECTORY_PAGE_SIZE;
	let order = `${where.join(" AND ")} ORDER BY id DESC LIMIT ${DIRECTORY_PAGE_SIZE} OFFSET ${offset}`;
	let shown: number[] = [];
	if (sort == "active") {
		const everyone = await dbMultiSelect(["id", "hex"], "registered", where.join(" AND "), params, false);
		shown = everyone.map((row: any) => ({ id: Number(row.id), last: active?.last.get(String(row.hex)) || 0 }))
			.sort((a, b) => b.last - a.last || b.id - a.id).slice(offset, offset + DIRECTORY_PAGE_SIZE).map(row => row.id);
		order = `id IN (${shown.length ? shown.join(",") : "0"})`;
	}

	const rows = await dbMultiSelect(
		["id", "username", "domain", "hex", "UNIX_TIMESTAMP(date) AS since",
		 "EXISTS(SELECT 1 FROM lightning l WHERE l.pubkey = registered.hex AND l.active = 1) AS redirects"],
		"registered",
		order, sort == "active" ? [] : params, false);
	if (sort == "active") rows.sort((a: any, b: any) => shown.indexOf(Number(a.id)) - shown.indexOf(Number(b.id)));

	const profiles = await profilesFor(rows.map((row: any) => String(row.hex || "")));
	const users = rows.map((row: any) => {
		const profile = profiles.get(String(row.hex));
		const card = profile || profileCard("");
		return {
			username: String(row.username || ""),
			domain: String(row.domain || ""),
			hex: String(row.hex || ""),
			...card,
			zaps: card.zaps || Number(row.redirects) == 1,
			hasProfile: !!profile,
			since: Number(row.since) || 0,
			last: active?.last.get(String(row.hex)) || 0,
			files: active?.files.get(String(row.hex)) || 0,
		};
	});

	return { users, total, page: current, pages, q, domain, domains, sort, first, layout, choose, hasActivity: !!active, pageSize: DIRECTORY_PAGE_SIZE };
};

const loadDirectoryPage = async (req: Request, res: Response, version:string): Promise<Response | void>  => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`loadDirectoryPage - Attempt to access ${req.path} with unauthorized IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

    // Check if current module is enabled
	if (!isModuleEnabled("frontend", req.hostname)) {
        logger.info(`loadDirectoryPage - Attempt to access a non-active module: frontend | IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	if (!isPageShown("directory", req.hostname)) return loadNotFoundPage(req, res);

	logger.info(`loadDirectoryPage - GET /api/${version}/directory`, "|", getClientInfo(req).ip);

    // Active modules
    const activeModules = getModules(req.hostname,true);
    res.locals.activeModules = activeModules; 

    // General locals
    const page = "directory"
    res.locals.version = getConfig(req.hostname, ["version"]);
    res.locals.serverHost = getConfig(req.hostname, ["server", "host"]);
    res.locals.siteName = getConfig(req.hostname, ["appearance", "siteName"]) || res.locals.serverHost;
    res.locals.title = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "title"]));
    res.locals.description = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "description"]));
    res.locals.noindex = getConfig(req.hostname, ["appearance", "pages", page, "noindex"]);
    res.locals.socialImage = getConfig(req.hostname, ["appearance", "pages", page, "socialImage"]) || getConfig(req.hostname, ["appearance", "socialImage"]);

    // Set auth cookie
    setAuthCookie(res, req.cookies.authkey);

    // Check admin privileges. Only for information, never used for authorization
    await noteAllowed(req);

    res.locals.directory = await getDirectoryPage(req);

    res.render("directory.ejs", {request: req});
};

const loadToolsPage = async (req: Request, res: Response, version:string, page: "tools" | "converter" = "tools"): Promise<Response | void>  => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`loadToolsPage - Attempt to access ${req.path} with unauthorized IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

    // Check if current module is enabled
	if (!isModuleEnabled("frontend", req.hostname)) {
        logger.info(`loadToolsPage - Attempt to access a non-active module: frontend | IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	if (!isPageShown(page, req.hostname)) {
		if (page == "converter" && isPageShown("tools", req.hostname)) return res.redirect("/tools");
		return loadNotFoundPage(req, res);
	}

	logger.info(`loadToolsPage - GET /api/${version}/${page}`, "|", getClientInfo(req).ip);

    // Active modules
    const activeModules = getModules(req.hostname,true);
    res.locals.activeModules = activeModules; 

    // General locals
    res.locals.version = getConfig(req.hostname, ["version"]);
    res.locals.serverHost = getConfig(req.hostname, ["server", "host"]);
    res.locals.siteName = getConfig(req.hostname, ["appearance", "siteName"]) || res.locals.serverHost;
    res.locals.title = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "title"]));
    res.locals.description = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "description"]));
    res.locals.noindex = getConfig(req.hostname, ["appearance", "pages", page, "noindex"]);
    res.locals.socialImage = getConfig(req.hostname, ["appearance", "pages", page, "socialImage"]) || getConfig(req.hostname, ["appearance", "socialImage"]);

    // Set auth cookie
    setAuthCookie(res, req.cookies.authkey);

    // Check admin privileges. Only for information, never used for authorization
    await noteAllowed(req);

    res.locals.relayUrl = isModuleEnabled("relay", req.hostname) ? getRelayUrl(req.hostname) : "";
    if (page == "converter") {
        // Search engines know it with the slash.
        res.locals.canonicalPath = "/converter/";
        res.locals.jsonLdExtra = { "@type": "WebApplication", "name": "npub to hex converter", "applicationCategory": "UtilitiesApplication", "operatingSystem": "Any", "offers": { "@type": "Offer", "price": 0, "priceCurrency": "EUR" } };
    }
    res.render(`${page}.ejs`, {request: req});
};

const loadRegisterPage = async (req: Request, res: Response, version:string): Promise<Response | void>  => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`loadRegisterPage - Attempt to access ${req.path} with unauthorized IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

    // Check if current module is enabled
	if (!isModuleEnabled("frontend", req.hostname)) {
        logger.info(`loadRegisterPage - Attempt to access a non-active module: frontend | IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

	if (!isPageShown("register", req.hostname)) return loadNotFoundPage(req, res);

	logger.info(`loadRegisterPage - GET /api/${version}/register`, "|", getClientInfo(req).ip);

    // Active modules
    const activeModules = getModules(req.hostname,true);
    res.locals.activeModules = activeModules; 

    // General locals
    const page = "register"
    res.locals.version = getConfig(req.hostname, ["version"]);
    res.locals.serverHost = getConfig(req.hostname, ["server", "host"]);
    res.locals.siteName = getConfig(req.hostname, ["appearance", "siteName"]) || res.locals.serverHost;
    res.locals.title = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "title"]));
    res.locals.description = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "description"]));
    res.locals.noindex = getConfig(req.hostname, ["appearance", "pages", page, "noindex"]);
    res.locals.socialImage = getConfig(req.hostname, ["appearance", "pages", page, "socialImage"]) || getConfig(req.hostname, ["appearance", "socialImage"]);

    // Set auth cookie
    setAuthCookie(res, req.cookies.authkey);

    // Check admin privileges. Only for information, never used for authorization
    await noteAllowed(req);

    // Its title is about the address, unless they wrote their own.
    if (!isModuleEnabled("nostraddress", req.hostname) && getConfig(req.hostname, ["appearance", "pages", page, "title"]) == defaultConfig.appearance.pages.register.title) res.locals.title = `Register — ${res.locals.siteName}`;

    // What an account gives here, and how many have one.
    const quota = quotaSettings([req.hostname]);
    res.locals.quotaGb = quota.enabled ? quota.registeredGB : 0;
    res.locals.relayUrl = isModuleEnabled("relay", req.hostname) && getConfig(req.hostname, ["register", "offerRelay"]) !== false ? getRelayUrl(req.hostname) : "";
    res.locals.blossomUrl = isModuleEnabled("media", req.hostname) && getConfig(req.hostname, ["register", "offerFiles"]) !== false ? `https://${getConfig(req.hostname, ["media", "useCDNPrefix"]) ? "cdn." : ""}${req.hostname}` : "";
    res.locals.registeredCount = await homeFeedCache("register:count", 600, async () => Number(await dbSelect("SELECT COUNT(*) AS c FROM registered WHERE active = 1", "c", []) || 0));

    res.locals.bunkerRelays = bunkerRelays(req.hostname);

    // Another address for whoever is signed in.
    res.locals.sessionKey = HEX64.test(String(req.session.identifier || "")) ? req.session.identifier : "";

    // Back to pay for a name they already have waiting. Only then, or a link could register any name for them.
    const { pay, name, domain } = req.query;
    res.locals.payNow = !!pay && !!res.locals.sessionKey && typeof name == "string" && !!name && typeof domain == "string" && !!await getUnpaidRegistration(res.locals.sessionKey, domain, name);

    res.render("register.ejs", {request: req});
};

// Public, reviewed, safe files, as the home and the upload page show them.
const publicFiles = async (host: string, rest: string, params: string[] = []): Promise<any[]> => {
    const rows = await dbMultiSelect(
        ["id", "filename", "hash", "original_hash", "mimetype", "dimensions", "blurhash", "pubkey", "filesize", "UNIX_TIMESTAMP(date) AS created"],
        "mediafiles",
        `active = '1' AND visibility = '1' AND checked = '1' AND nsfw = '0' AND original_hash IS NOT NULL ${rest}`,
        params, false);
    return (await withoutBanned(rows)).map((r: any) => ({
        ...r,
        url: getFileUrl(r.filename, "", host),
        ext: (r.filename || "").toString().toLowerCase().split(".").pop() || "",
    }));
};

const recentPublicMedia = (req: Request) => homeFeedCache(`home:${req.hostname || "default"}:media`, 60, () => publicFiles(req.hostname, "ORDER BY id DESC LIMIT 16"));

// The ones with more downloads in a week. Most downloads are of files that aren't public: a few more are read.
const POPULAR_DAYS = 7;
const POPULAR_READ = 300;
const popularPublicMedia = (req: Request) => homeFeedCache(`home:${req.hostname || "default"}:popular`, 1800, async () => {
    const top = (await dbMultiSelect(["LOWER(HEX(hash)) AS hash"], "mediadownloads", "day >= CURDATE() - INTERVAL ? DAY GROUP BY hash ORDER BY SUM(downloads) DESC LIMIT ?", [POPULAR_DAYS, POPULAR_READ], false)).map(row => String(row.hash));
    if (top.length == 0) return [];
    const files = await publicFiles(req.hostname, `AND hash IN (${top.map(() => "?").join(",")}) ORDER BY id`, top);
    // The same file can be of several people: once is enough.
    const byHash = new Map(files.map(file => [String(file.hash).toLowerCase(), file]));
    return top.flatMap(hash => byHash.get(hash) ?? []).slice(0, 16);
});

const GALLERY_FIRST = 48;

// The first files of the gallery, drawn by the server so they show before any script
// runs. The browser goes on from `next` (GET /api/v2/media/listpublic?before=).
const firstPublicFiles = (req: Request): Promise<{ files: any[], next: number | null }> => homeFeedCache(`gallery:${req.hostname || "default"}:first`, 20, async () => {
    const rows = await dbMultiSelect(
        ["id", "filename", "hash", "original_hash", "mimetype", "dimensions", "blurhash", "pubkey", "filesize", "UNIX_TIMESTAMP(date) AS created"],
        "mediafiles",
        "active = '1' AND visibility = '1' AND checked = '1' AND nsfw = '0' AND original_hash IS NOT NULL ORDER BY id DESC LIMIT ?",
        [GALLERY_FIRST], false);
    return {
        files: (await withoutBanned(rows)).map((r: any) => ({
            id: r.id,
            url: getFileUrl(r.filename, r.pubkey, req.hostname),
            mime: r.mimetype || "",
            hash: r.original_hash || r.hash || "",
            dim: r.dimensions || "",
            size: Number(r.filesize) || 0,
            created: Number(r.created) || 0,
            pubkey: r.pubkey || "",
            color: blurColor(r.blurhash),
        })),
        next: rows.length == GALLERY_FIRST ? Number(rows[rows.length - 1].id) : null,
    };
}, 3);

// The last public files of a key, beside the notes of its profile.
const PROFILE_FILES = 9;
const lastFilesOf = async (req: Request, pubkey: string): Promise<any[]> => {
    const rows = await dbMultiSelect(
        ["id", "filename", "hash", "original_hash", "mimetype", "dimensions", "pubkey", "filesize", "UNIX_TIMESTAMP(date) AS created"],
        "mediafiles",
        "pubkey = ? AND active = '1' AND visibility = '1' AND checked = '1' AND nsfw = '0' AND original_hash IS NOT NULL ORDER BY id DESC LIMIT ?",
        [pubkey, PROFILE_FILES], false);
    return (await withoutBanned(rows)).map((r: any) => ({
        ...r,
        hash: r.original_hash || r.hash || "",
        url: getFileUrl(r.filename, r.pubkey, req.hostname),
        ext: String(r.filename || "").split(".").pop()?.toLowerCase() || "",
    }));
};

const loadCdnPage = async (req: Request, res: Response, version:string): Promise<Response | void>  => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`loadCdnPage - Attempt to access ${req.path} with unauthorized IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

    // Check if current module is enabled
    if (!isModuleEnabled("frontend", req.hostname)) {
        logger.info(`loadCdnPage - Attempt to access a non-active module: frontend | IP:`, getClientInfo(req).ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    if (!isPageShown("cdn", req.hostname)) return loadNotFoundPage(req, res);

    logger.info(`loadCdnPage - GET /api/${version}/cdn`, "|", getClientInfo(req).ip);

    if (await isAutoLoginEnabled(req,res)){logger.info("First use detected. Showing alert on frontend", "|", )}

    // Active modules
    const activeModules = getModules(req.hostname,true);
    res.locals.activeModules = activeModules; 

    // General locals
    const page = "cdn"
    res.locals.version = getConfig(req.hostname, ["version"]);
    res.locals.serverHost = getConfig(req.hostname, ["server", "host"]);
    res.locals.siteName = getConfig(req.hostname, ["appearance", "siteName"]) || res.locals.serverHost;
    res.locals.title = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "title"]));
    res.locals.description = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "description"]));
    res.locals.noindex = getConfig(req.hostname, ["appearance", "pages", page, "noindex"]);
    res.locals.socialImage = getConfig(req.hostname, ["appearance", "pages", page, "socialImage"]) || getConfig(req.hostname, ["appearance", "socialImage"]);

    // Set auth cookie
    setAuthCookie(res, req.cookies.authkey);

    // Check admin privileges. Only for information, never used for authorization
    await noteAllowed(req);

    // What the page says about the service, and a strip of what people upload.
    res.locals.upload = {
        maxMB: Number(getConfig(req.hostname, ["media", "maxMBfilesize"])) || 0,
        paid: isModuleEnabled("payments", req.hostname),
        cdn: getConfig(req.hostname, ["media", "useCDNPrefix"]) ? `cdn.${res.locals.serverHost}` : res.locals.serverHost,
    };
    res.locals.homeMedia = isModuleEnabled("media", req.hostname) ? await recentPublicMedia(req) : [];

    res.render("cdn.ejs", {request: req});
};

/**
 * Fetch a slice of public notes (kind 1) for the relay feed. Filters out non-note
 * events that the previous query was leaking (reactions, follows, profile metadata,
 * deletions, etc.) and caps the time window so we don't drag in months of history.
 * Used by both the SSR relay page and the load-more API endpoint.
 *
 * @param before   Cursor: the `id` of the last event of the page before. Pass null for the first page.
 * @param limit    Max rows to return (clamped to [1,100]).
 * @param daysBack How far back to look in days (default 30).
 */
/**
 * Compute the two relay KPIs (total events + last-hour events).
 *
 * The previous version filtered both queries by `active='1'` and took ~10s on a 300k+
 * row table — the `active` column has terrible selectivity (~95% of rows match) so
 * the optimizer can't shortcut. Dropping the filter lets the total use the smallest
 * index (PRIMARY) and the recent use `idx_created_at` for a tight range scan; both
 * land in single-digit milliseconds. The visible side effect is that deactivated /
 * banned events count toward the totals — that's fine for a public KPI and actually
 * matches the operator's preference for "stats grandes".
 *
 * A 10s Redis layer stays as cheap insurance under burst traffic; with TTL well below
 * the per-visitor polling interval each navigator still sees a fresh number.
 */
// Notes and the rest by the hour, the last 24, oldest first. The current hour is the last one.
const relayHours = (): Promise<number[]> => homeFeedCache("relay:hours", 300, () => countEventHours(Math.floor(Date.now() / 1000)));

const fetchRelayStats = async (hostname: string): Promise<{total: number, recent: number}> => {
    return homeFeedCache(`relay:stats:${hostname}`, 10, async () => {
        const oneHourAgo = Math.floor(Date.now() / 1000) - 3600;
        const [total, recent] = await Promise.all([getActiveEventsTotal(), countEventsSince(oneHourAgo)]);
        return { total, recent };
    });
};

// What the relay hides (bans, deletions waiting for the flush, expired events) is hidden on
// the web too, and what the admin leaves out of the pages by hashtag. Applied to cached lists as
// well, so a ban shows at once.
const visibleNotes = (rows: any[], host: string): any[] => {
    const now = Math.floor(Date.now() / 1000);
    const isShown = createNoteFilter(getConfig(host, ["relay", "feedHiddenTags"]), getConfig(host, ["relay", "feedHideSensitive"]) !== false);
    return rows.filter(row => {
        if (!isShown(row)) return false;
        if (isRelayHidden({ id: row.event_id, pubkey: row.pubkey }) || eventStore.pendingDelete.has(row.event_id)) return false;
        const expiration = /\["expiration", ?"(\d+)"/.exec(String(row.tags || ""))?.[1];
        return expiration == undefined || Number(expiration) >= now;
    });
};

// Whose notes a domain shows to anyone who comes by, null when its relay is for members only.
const getPublicNotes = (host: string): { tenantid?: number, excludeTenants?: number[] } | null => {
    if (getConfig(host, ["relay", "limitation", "auth_required"]) === true) return null;
    const isolated = getTenants().filter(tenant => getConfig(tenant.domain, ["relay", "isolated"]) === true);
    if (getConfig(host, ["relay", "isolated"]) !== true) return { excludeTenants: isolated.map(tenant => Number(tenant.id)) };
    // A host that is no tenant is the first one, for the relay too.
    return { tenantid: Number(isolated.find(tenant => tenant.domain == host)?.id) || 1 };
};

const NOTES_MAX_ROUNDS = 5;
const fetchRelayNotes = async (host: string, before: string | null = null, limit: number = 30, daysBack: number = 30, kinds: number[] = [1, 30023]): Promise<any[]> => {
    const sinceTimestamp = Math.floor(Date.now() / 1000) - (daysBack * 24 * 60 * 60);
    // Public-facing kinds with visual content: kind 1 (short notes) + kind 30023 (long-form
    // articles) by default. Caller can narrow the set (e.g. the home page uses only kind 1
    // for the snippet preview).
    const safeKinds = (kinds && kinds.length > 0 ? kinds : [1]).map(n => Number(n)).filter(n => Number.isFinite(n));
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
    const shown = getPublicNotes(host);
    if (shown == null) return [];
    // What is hidden leaves gaps: read on until the page is full, an empty one would look like the end.
    const notes: any[] = [];
    let from = before;
    for (let round = 0; round < NOTES_MAX_ROUNDS && notes.length < safeLimit; round++) {
        const page = await readNotes(safeKinds, sinceTimestamp, from, safeLimit, { ...getRelayBans(), ...shown }, getBannedWhere());
        notes.push(...visibleNotes(page.rows, host));
        if (page.next == null) break;
        from = page.next;
    }
    return notes.slice(0, safeLimit);
};

// The notes people talk about today, worked out every five minutes. They come whole and are given by pages.
const ACTIVE_NOTES = 120;
const fetchActiveNotes = async (host: string, before: string | null, limit: number): Promise<any[]> => {
    const shown = getPublicNotes(host);
    if (shown == null) return [];
    const all = visibleNotes(await homeFeedCache(`relay:active:${host}`, 300, () =>
        readTalkedNotes([1, 30023], Math.floor(Date.now() / 1000) - 86400, ACTIVE_NOTES, { ...getRelayBans(), ...shown })), host);
    const from = before == null ? 0 : all.findIndex(note => note.id == before) + 1;
    return before != null && from == 0 ? [] : all.slice(from, from + Math.max(1, Math.min(100, limit || 30)));
};

const getRelayStatsAPI = async (req: Request, res: Response): Promise<Response> => {

    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        return res.status(403).send({status: "error", message: reqInfo.comments});
    }

    if (!isModuleEnabled("relay", req.hostname)) {
        return res.status(403).send({status: "error", message: "Module is not enabled"});
    }

    const [{ total, recent }, hours] = await Promise.all([fetchRelayStats(req.hostname), relayHours()]);
    return res.status(200).send({ status: "success", total, recent, hours });
};

const getRelayNotesAPI = async (req: Request, res: Response): Promise<Response> => {

    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned == true) {
        return res.status(403).send({status: "error", message: reqInfo.comments});
    }

    if (!isModuleEnabled("relay", req.hostname)) {
        return res.status(403).send({status: "error", message: "Module is not enabled"});
    }

    const before = typeof req.query.before == "string" && req.query.before != "" ? req.query.before : null;
    const limit = req.query.limit ? Number(req.query.limit) : 30;
    const notes = req.query.sort == "active" ? await fetchActiveNotes(req.hostname, before, limit) : await fetchRelayNotes(req.hostname, before, limit, 30);
    return res.status(200).send({status: "success", notes});
};

const loadRelayPage = async (req: Request, res: Response, version:string): Promise<Response | void>  => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`loadRelayPage - Attempt to access ${req.path} with unauthorized IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

    // Check if current module is enabled
    if (!isModuleEnabled("frontend", req.hostname)) {
        logger.info(`loadRelayPage - Attempt to access a non-active module: frontend | IP:`, getClientInfo(req).ip);
        return res.status(403).send({"status": "error", "message": "Module is not enabled"});
    }

    if (!isPageShown("relay", req.hostname)) return loadNotFoundPage(req, res);

    logger.info(`loadRelayPage - GET /api/${version}/relay`, "|", getClientInfo(req).ip);

    // Active modules
    const activeModules = getModules(req.hostname,true);
    res.locals.activeModules = activeModules; 

    // General locals
    const page = "relay"
    res.locals.relayUrl = getRelayUrl(req.hostname);
    res.locals.version = getConfig(req.hostname, ["version"]);
    res.locals.serverHost = getConfig(req.hostname, ["server", "host"]);
    res.locals.siteName = getConfig(req.hostname, ["appearance", "siteName"]) || res.locals.serverHost;
    res.locals.title = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "title"]));
    res.locals.description = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "description"]));
    res.locals.noindex = getConfig(req.hostname, ["appearance", "pages", page, "noindex"]);
    res.locals.socialImage = getConfig(req.hostname, ["appearance", "pages", page, "socialImage"]) || getConfig(req.hostname, ["appearance", "socialImage"]);

    // Operator-configurable hero copy (matches the home page pattern). Each tenant sets
    // its own pageTitle/pageSubtitle/intro under appearance.pages.relay.* so multi-tenant
    // instances don't compete for SEO with identical defaults.
    res.locals.pageTitle = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "pageTitle"]));
    res.locals.pageSubtitle = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "pageSubtitle"]));
    res.locals.intro = replaceTokens(req.hostname, getConfig(req.hostname, ["appearance", "pages", page, "intro"]) || "");

    // Specific locals
    res.locals.serverPubkey = await hextoNpub(getConfig(req.hostname, ["server", "pubkey"]));
    // Without anything people talk about, the latest ones and no choice.
    const active = await fetchActiveNotes(req.hostname, null, 30);
    const order = siteLook(req.hostname).look.relayOrder;
    const asked = order != "choose" ? order : req.query.sort == "active" ? "active" : "new";
    res.locals.relaySort = active.length > 0 ? asked : "new";
    res.locals.relayChoose = active.length > 0 && order == "choose";
    res.locals.lastRelayNotes = res.locals.relaySort == "active" ? active : await fetchRelayNotes(req.hostname, null, 30, 30);

    // KPIs for the relay hero: total event count + last-hour count (live indicator).
    // Cached for 10s in fetchRelayStats so the same warm key serves both the SSR and
    // the per-15s polling from each visitor — the COUNT(*) on 300k+ rows takes ~10s
    // without caching, which would make the page feel hung.
    const [stats, hours] = await Promise.all([fetchRelayStats(req.hostname), relayHours()]);
    res.locals.relayHours = hours;
    res.locals.relayTotalEvents = stats.total;
    res.locals.relayRecentEvents = stats.recent;
    res.locals.relaySupportedNipsCount = supported_nips.length;
    // Per-tenant write policy. The hero badge label flips between "Public" and
    // "Authenticated" depending on `relay.limitation.auth_required` in the config.
    res.locals.relayAuthRequired = Boolean(getConfig(req.hostname, ["relay", "limitation", "auth_required"]));

    // Set auth cookie
    setAuthCookie(res, req.cookies.authkey);

    // Check admin privileges. Only for information, never used for authorization
    await noteAllowed(req);

    res.render("relay.ejs", {request: req});
};

// A key that uploaded something here, or that could.
const hasFiles = async (pubkey: string, tenant: string): Promise<boolean> =>
    isModuleEnabled("media", tenant) && (getConfig(tenant, ["media", "allowPublicUploads"]) == true || await countPubkeyFiles(pubkey) > 0);

const frontendLogin = async (req: Request, res: Response): Promise<Response> => {

	// Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.debug(`frontendLogin - Attempt to access ${req.path} with unauthorized IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": reqInfo.comments});
	}

    // Check if current module is enabled
	if (!isModuleEnabled("frontend", req.hostname)) {
        logger.debug(`frontendLogin - Attempt to access a non-active module: frontend | IP:`, getClientInfo(req).ip);
		return res.status(403).send({"status": "error", "message": "Module is not enabled"});
	}

    logger.info(`frontendLogin - POST /api/login`, "|", getClientInfo(req).ip);

    // Check if secureCookie is true and if the request is not secure
    if (req.session.cookie.secure && !req.secure) {
        logger.debug("Attempt to access a secure session over HTTP:","|","IP:", getClientInfo(req).ip);
        return res.status(400).send({"status": "error", "message": "Insecure connection"});
    }

    // OTC code request and return.
    if (req.params.param1 && req.params.param1.length <= 64) {
        const OTC = await generateOTC(req.hostname, req.params.param1, reqInfo.ip);
        if (OTC) {
            logger.info(`frontendLogin - One-time code generated for ${req.params.param1}`, "|", getClientInfo(req).ip);
            return res.status(200).send({"status": "success", "message": "One-time code generated", "relays": OTC});
        } else {
            logger.debug(`frontendLogin - Failed to generate one-time code for ${req.params.param1}`, "|", getClientInfo(req).ip);
            return res.status(401).send({"status": "error", "message": "Failed to generate one-time code"});
        }
    }

    if ((req.body.pubkey === "" || req.body.pubkey == undefined) && (req.body.username === '' || req.body.password === '')){
        logger.debug(`frontendLogin - No credentials used to login. Refusing`, getClientInfo(req).ip);
        return res.status(401).send({"status": "error", "message": "No credentials used to login"});
    }

    // "Stay signed in on this device": a tag of the signature, or a field of the form.
    const keep = String(req.body.rememberMe || (Array.isArray(req.body.tags) ? req.body.tags.find((tag: string[]) => tag[0] === "cookie")?.[1] : "")) === "true";

    let canLogin = false;
    let loginMessage = "Invalid credentials";
    if (req.body.pubkey != undefined){
        const signed = await isNIP98Valid(req.body, req, false, false, true);
        canLogin = signed.status === "success";
        // The key is proved before this one is said.
        if (!canLogin) loginMessage = (signed.message == PUBKEY_REFUSED && !await isPubkeyBanned(req.body.pubkey) && await offMessage(req.body.pubkey)) || signatureProblem(signed.message);
        // A key without an address signs in to look after its files.
        else if (!await hasAccount(req.body.pubkey) && !await hasFiles(req.body.pubkey, req.hostname)) {
            canLogin = false;
            loginMessage = "This key has no address and no files here";
        }
    }
    if (req.body.username != undefined && req.body.password != undefined){
        const loginPubkey = await getPasswordUser(req.body.username, req.body.password, false);
        canLogin = loginPubkey != "";
        if (canLogin) {req.body.pubkey = loginPubkey} else {loginMessage = await offMessage(await getOffPasswordUser(req.body.username, req.body.password)) || "Invalid username or password"}
    }
    // Whoever has just registered: the key proved itself then, in this same session.
    if (req.body.registered === true && !canLogin){
        const registering = req.session.registering;
        // The page says which key it registered: this session may remember another from before.
        const known = registering && registering.until > Date.now() && (req.body.key === undefined || req.body.key === registering.key) ? registering.key : "";
        canLogin = known != "" && await isPubkeyValid(known, false);
        if (canLogin) {req.body.pubkey = known; delete req.session.registering} else {loginMessage = "Sign in to go on"}
    }
    if (req.body.otc != undefined){
        loginMessage = "Invalid one-time code";
        const result = await verifyOTC(req.body.otc, req.body.otcKey, reqInfo.ip);
        if(result != ""){
            req.body.pubkey = result;
            // Activated by an admin before its code. A row that isn't active still has its registration to finish.
            const row = await dbMultiSelect(["id"], "registered", "hex = ? and active = 1 and pendingotc = 1", [req.body.pubkey], true);
            if (row.length > 0) await dbUpdate("registered", {"pendingotc": 0}, ["hex", "active"], [req.body.pubkey, 1]);
            canLogin = await isPubkeyValid(req.body.pubkey, false);
            if (!canLogin) {loginMessage = (!await isPubkeyBanned(result) && await offMessage(result)) || "Invalid one-time code"}
        }
    } 
    if (!canLogin) {
        logger.debug(`frontendLogin - Failed login attempt for ${req.body.pubkey || req.body.username || req.body.otcKey || "a one-time code"}`, "|", getClientInfo(req).ip);
        return res.status(401).send({"status": "error", "message": loginMessage});
    }

    // A new session: nothing of the one from before signing in stays valid.
    await new Promise<void>((resolve, reject) => req.session.regenerate(error => error ? reject(error) : resolve()));
    req.session.identifier = req.body.pubkey;

    const authToken = generateAuthToken(req.session.identifier, await(isPubkeyAllowed(req.session.identifier)), keep);
    
    if (!authToken) {
        logger.error("Failed to set authToken for", req.session.identifier);
        return res.status(500).send({"status": "error", "message": "Internal server error"});
    }
    setAuthCookie(res, authToken);

    // Check admin privileges. Only for information, never used for authorization
    await noteAllowed(req);

    logger.info(`frontendLogin - logged in as ${req.session.identifier} successfully`, "|", getClientInfo(req).ip);
    return res.status(200).send({"status": "success", "message": "Logged in successfully"});
    
};

const loadResource = async (req: Request, res: Response): Promise<Response | void> => {

    // Check if the request IP is allowed
	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.info(`loadResource - Attempt to access ${req.path} with unauthorized IP:`, getClientInfo(req).ip);
        res.status(404).send();
        return;
	}

    // Check if current module is enabled
	if (!isModuleEnabled("frontend", req.hostname)) {
        logger.info(`loadResource - Attempt to access a non-active module: frontend | IP:`, getClientInfo(req).ip);
        res.status(404).send();
        return;
	}

    logger.debug(`loadResource - GET /api/resource/${req.params.filename}`, "|", getClientInfo(req).ip);
    
    const tenant = getConfig("", ["multiTenancy"]) ? req.query.domain || req.hostname : "" as string;
    if (typeof tenant !== "string") {
        logger.debug("loadResource - Invalid tenant name:", tenant, "|", getClientInfo(req).ip);
        res.status(404).send();
        return;
    }
    const resourcePath = await getResource(tenant, req.params.filename || req.path.toString().split("/").pop() || "");
    if (resourcePath == null) {
        logger.debug(`loadResource - Resource not found: ${req.params.filename || req.path}`, "|", getClientInfo(req).ip);
        res.status(404).send();
        return;
    }

    // Set headers
    const ext = path.extname(resourcePath).toLowerCase();
    const mimeTypes: {[key: string]: string} = {
        ".js": "application/javascript",
        ".css": "text/css",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".gif": "image/gif",
        ".webp": "image/webp",
        ".json": "application/json",
        ".html": "text/html",
        ".svg": "image/svg+xml",    
        ".ico": "image/x-icon",
        ".woff": "font/woff",
        ".woff2": "font/woff2",
        ".ttf": "font/ttf",
        ".eot": "application/vnd.ms-fontobject",
        ".otf": "font/otf"
    };

    const contentType = mimeTypes[ext] || "application/octet-stream";
    res.setHeader("Content-Type", contentType);
    if (ext == ".svg") res.setHeader("Content-Security-Policy", DRAWING_POLICY);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=14400, immutable");
    if (
        contentType.startsWith("image/") ||
        contentType.startsWith("font/")  ||
        contentType.startsWith("video/") ||
        contentType.startsWith("audio/")
    ) {
        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    }
    res.removeHeader("Cross-Origin-Opener-Policy");

    res.sendFile(path.resolve(resourcePath));
    return;

};

const loadTheme = async (req: Request, res: Response): Promise<void> => {

    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned || !isModuleEnabled("frontend", req.hostname)) {
        logger.info(`loadTheme - Attempt to access ${req.path} with unauthorized IP:`, getClientInfo(req).ip);
        res.status(404).send();
        return;
    }

    // Check if current module is enabled
	if (!isModuleEnabled("frontend", req.hostname)) {
        logger.info(`loadTheme - Attempt to access a non-active module: frontend | IP:`, getClientInfo(req).ip);
        res.status(404).send();
        return;
	}

    logger.debug(`loadTheme - GET /api/resource/${req.params.filename}`, "|", getClientInfo(req).ip);

    res.setHeader("Content-Type", "text/css");
    // Cacheable: it only changes when an admin edits appearance settings.
    // Express's auto-ETag turns revalidations into cheap 304s after max-age.
    res.setHeader("Cache-Control", "public, max-age=300, must-revalidate");
    res.send(siteLook(req.hostname).css);
};

// Public profiles of the addresses on this domain with something to see (the last active
// first and since when), banned keys left out. Built at most once an hour per host.
const SITEMAP_PROFILES_MAX = 20000;
const sitemapProfiles = new Map<string, { at: number, pages: typeof sitemapPages }>();
const profilePagesFor = async (host: string): Promise<typeof sitemapPages> => {
    const cached = sitemapProfiles.get(host);
    if (cached && Date.now() - cached.at < 3600_000) return cached.pages;
    const known = await getActivity();
    const rows = await dbMultiSelect(["username", "hex"], "registered",
        `domain = ? AND ${LISTED_ROW} AND username <> '' ORDER BY id DESC LIMIT ${SITEMAP_PROFILES_MAX}`, [host], false);
    const now = Date.now() / 1000;
    const pages = rows.map((row: any) => ({ username: String(row.username), last: known?.last.get(String(row.hex)) || 0 }))
        .filter(profile => !known || profile.last > 0)
        .sort((a, b) => b.last - a.last)
        .map((profile): typeof sitemapPages[number] => ({ path: `/u/${encodeURIComponent(profile.username)}`, lastmod: profile.last > 0 ? new Date(Math.min(profile.last, now) * 1000).toISOString().slice(0, 10) : "", changefreq: "weekly", priority: 0.3 }));
    // Not known yet who is active, right after a start: everyone, and asked again next time.
    if (known) sitemapProfiles.set(host, { at: Date.now(), pages });
    return pages;
};

// Whether a page of the sitemap answers on this domain.
const isSitePage = (path: string, host: string): boolean => {
    if (path == "/documentation/names") return isPageShown("docs", host) && isModuleEnabled("register", host);
    const names: { [path: string]: string } = { "/media": "cdn", "/documentation": "docs", "/converter/": "converter" };
    return isPageShown(names[path] || path.slice(1), host);
};

const loadSitemap = async (req: Request, res: Response): Promise<void> => {
    const proto = (req.headers["x-forwarded-proto"] as string) || req.protocol || "https";
    const baseUrl = `${proto}://${req.hostname}`;
    let profiles: typeof sitemapPages = [];
    // Any other name can come in a request, and each one would be kept.
    try { if (isOwnHost(req.hostname)) profiles = await profilePagesFor(req.hostname); }
    catch (error) { logger.warn(`loadSitemap - Profiles left out: ${error}`); }
    const sitemap = generateSitemap([...sitemapPages.filter(page => isSitePage(page.path, req.hostname)), ...profiles], baseUrl);
    res.setHeader("Content-Type", "application/xml");
    res.send(sitemap);
};

const loadRobots = async (req: Request, res: Response): Promise<void> => {
    const proto = (req.headers["x-forwarded-proto"] as string) || req.protocol || "https";
    const baseUrl = `${proto}://${req.hostname}`;
    const body = [
        "User-agent: *",
        "Disallow: /api/v2/admin",
        "Disallow: /dashboard",
        "Disallow: /settings",
        "Allow: /",
        "",
        `Sitemap: ${baseUrl}/sitemap.xml`,
        "",
    ].join("\n");
    res.setHeader("Content-Type", "text/plain");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.send(body);
};

// A word nobody wrote means reading every note: two at once, two seconds at most.
const noteSearchSlots = createSlots(2);
const searchNotes = async (text: string, host: string): Promise<any[]> => {
    const shown = getPublicNotes(host);
    if (shown == null) return [];
    if (!await noteSearchSlots.acquire(1500)) return [];
    try {
        return await findNotes(text, 5, { ...getRelayBans(), ...shown }, getBannedWhere());
    } catch (error) {
        logger.debug(`searchNotes - ${error}`);
        return [];
    } finally {
        noteSearchSlots.release();
    }
};

const unifiedSearch = async (req: Request, res: Response): Promise<Response | void> => {

    const reqInfo = await isIpAllowed(req);
    if (reqInfo.banned) return res.status(403).send({status:"error", message:reqInfo.comments});
    if (!isModuleEnabled("frontend", req.hostname)) return res.status(403).send({status:"error", message:"Module is not enabled"});

    const q = (req.query.q || "").toString().trim();
    if (q.length < 2 || q.length > 64) return res.json({ users: [], media: [], events: [] });

    const mediaEnabled = isModuleEnabled("media", req.hostname);
    const relayEnabled = isModuleEnabled("relay", req.hostname);
    const registerEnabled = isModuleEnabled("register", req.hostname);
    const like = `%${q.replace(/[%_]/g, c => "\\" + c)}%`;
    const hostKey = req.hostname || "default";

    // Keyed on user input: plain 30 s ttl, no stale copies that random queries would pile up
    const result = await homeFeedCache(`search:${hostKey}:${q.toLowerCase()}`, 30, async () => {
        const [users, media, events] = await Promise.all([
            registerEnabled
                ? dbMultiSelect(["username", "domain", "hex"], "registered",
                    `${LISTED_ROW} AND ${asText("username")} LIKE ? ORDER BY id DESC LIMIT 8`,
                    [like], false)
                : Promise.resolve([]),
            mediaEnabled
                ? dbMultiSelect(["id", "filename", "hash", "original_hash", "mimetype", "dimensions", "blurhash", "pubkey", "filesize", "UNIX_TIMESTAMP(date) AS created"], "mediafiles",
                    `active = 1 AND visibility = 1 AND checked = 1 AND nsfw = 0 AND original_hash IS NOT NULL AND ${asText("filename")} LIKE ? ORDER BY id DESC LIMIT 8`,
                    [like], false)
                : Promise.resolve([]),
            relayEnabled ? searchNotes(q, req.hostname) : Promise.resolve([]),
        ]);
        const mediaWithUrl = (await withoutBanned(media as any[])).map(m => ({ ...m, url: getFileUrl(m.filename, "", req.hostname) }));
        return { users, media: mediaWithUrl, events };
    }, 1);

    return res.json({ ...result, events: visibleNotes(result.events, req.hostname) });
};

// Sizes logged by lib/diagnostics.ts, to see what grows.
registerGauge("home.inflight", () => homeFeedInflight.size);

export {loadDashboardPage, 
        loadSettingsPage, 
        loadMdPage,
        loadNotFoundPage,
        getNoteThread,
    loadNotePage,
        loadGalleryPage,
        loadDocsPage, 
        loadRegisterPage,
        loadLoginPage, 
        loadHomePage,
        loadCdnPage,
        frontendLogin,
        loadProfilePage,
        loadDirectoryPage,
        loadToolsPage,
        loadRelayPage,
        getRelayNotesAPI,
        getRelayStatsAPI,
        loadResource,
        loadTheme,
        loadSitemap,
        loadRobots,
        unifiedSearch
    };