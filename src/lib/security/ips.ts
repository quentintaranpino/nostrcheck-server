
import { Request } from "express";
import { IncomingMessage } from "http";
import net from "net";

import { connect, dbUpdate, dbMultiSelect, dbUpsert, dbDelete, dbInsert } from "../database/core.js";
import { logger } from "../logger.js";

import { banEntity, isAnyEntityBanned } from "./banned.js";
import { limitedBy } from "./net.js";

import { IpInfo } from "../../interfaces/security.js";
import { getDomainId } from "./domain.js";
import { getConfig, isModuleEnabled } from "../config/core.js";
import { initRedis } from "../redis/client.js";
import { registerGauge } from "../diagnostics.js";

const ipUpdateBatch = new Map<string, { dbid: string; firstseen: number; lastseen: number; reqcountIncrement: number }>();
const redisCore = await initRedis(0, false);


/**
 * Logs a new IP address in the database and Redis.
 * @param ip - The IP address to log.
 * @returns Promise resolving to `true` if the operation was successful, otherwise `false`.
 */
const logNewIp = async      (ip: string):
                 Promise<{  dbid: string; 
                            active: string; 
                            checked: string; 
                            banned: string; 
                            firstseen: string; 
                            lastseen: string; 
                            reqcount: string; 
                            infractions: string; 
                            comments: string;}> => {

    if (!isModuleEnabled("security", "")) {
        return {dbid: "0", active: "1", checked: "1", banned: "0", firstseen: "0", lastseen: "0", reqcount: "0", infractions: "0", comments: ""};
    }
  
    if ((!ip || ip.length < 2) && getConfig("", ["environment"]) !== "development") {
        logger.debug(`logNewIp - Invalid IP address: ${ip}`);
        return {dbid: "0", active: "0", checked: "0", banned: "1", firstseen: "0", lastseen: "0", reqcount: "0", infractions: "0", comments: ""};
    }

    const now = Date.now();
    const redisKey = `ips:${ip}`;
    const redisWindowKey = `ips:window:${ip}`;
    // Window, hash and oldest entry in one round trip: this runs on every request.
    const window = await redisCore.slidingWindowIncrementWithHash(redisWindowKey, now, 60000, 70, redisKey);
    const reqcount = window.count;
    const redisData = window.hash;

    let firstseenValue: string;
    let oldestTimestamp: number | null = null;
    if (!redisData || !redisData.firstseen) {
        oldestTimestamp = window.oldest;
        firstseenValue = (oldestTimestamp ?? now).toString();
    } else {
        firstseenValue = redisData.firstseen; 
    }

    logger.debug(`logNewIp - IP: ${ip} | reqcount: ${reqcount}, oldestTimestamp: ${oldestTimestamp}, firstseen: ${firstseenValue}`);

    if (Object.keys(redisData).length === 0 || redisData.dbid === undefined) {
        const ipDbData = await dbMultiSelect(["id", "active", "checked", "infractions", "comments"], "ips", "ip = ?", [ip], true);
        if (!ipDbData || ipDbData.length === 0) {
            const dbid = await dbUpsert("ips", { active: 1, checked: 0, ip, firstseen: now, lastseen: now, reqcount: reqcount }, ["ip"]);
            if (dbid === 0) logger.error(`logNewIp - Error upserting new IP: ${ip}`);
              
            return { 
                dbid: dbid.toString(), 
                active: "1", 
                checked: "0", 
                banned: "0", 
                firstseen: now.toString(), 
                lastseen: now.toString(), 
                reqcount: reqcount.toString(), 
                infractions: "0", 
                comments: "" 
            };
        }
    
        const infractions = ipDbData[0].infractions ? ipDbData[0].infractions.toString() : "0";
        const comments = ipDbData[0].comments ? ipDbData[0].comments.toString() : "";
  
        await redisCore.hashSet(redisKey, {
            dbid: ipDbData[0].id,
            active: ipDbData[0].active ? "1" : "0",
            checked: ipDbData[0].checked ? "1" : "0",
            banned: "0",
            firstseen: firstseenValue,
            lastseen: now.toString(),
            reqcount: reqcount.toString(),
            infractions: infractions,
            comments: comments
        }, 60);
    
        return {
            dbid: ipDbData[0].id.toString(),
            active: ipDbData[0].active ? "1" : "0",
            checked: ipDbData[0].checked ? "1" : "0",
            banned: "0",
            firstseen: firstseenValue,
            lastseen: now.toString(),
            reqcount: reqcount.toString(),
            infractions: infractions,
            comments: comments
        };
    
    } else {
        // Bookkeeping the answer doesn't depend on: the request doesn't wait for it.
        redisCore.hashSet(redisKey, {
            firstseen: firstseenValue,
            lastseen: now.toString(),
            reqcount: reqcount.toString()
        }, 60);
        queueIpUpdate(redisData.dbid, Number(redisData.lastseen), now, 1);
  
        return {
            dbid: redisData.dbid, 
            active: redisData.active, 
            checked: redisData.checked, 
            banned: redisData.banned, 
            firstseen: firstseenValue, 
            lastseen: now.toString(), 
            reqcount: reqcount.toString(), 
            infractions: redisData.infractions, 
            comments: redisData.comments
        };
    }   
};

const firstForwarded = (val: string | string[] | undefined): string | undefined =>
    !val ? undefined : Array.isArray(val) ? val[0].trim() : val.split(",")[0].trim();
  
const stripIpv6Prefix = (ip: string): string =>
ip.startsWith("::ffff:") ? ip.slice(7) : ip === "::1" ? "127.0.0.1" : ip;
  
const normalizeIp = (raw: string): string => stripIpv6Prefix(raw);

// Forwarding headers are only believed from a proxy in front of us: loopback,
// a private network (nginx, docker) or Cloudflare. Anyone else reaching the
// port directly could put any address in them and dodge a ban.
const trustedProxies = new net.BlockList();
trustedProxies.addSubnet("127.0.0.0", 8, "ipv4");
trustedProxies.addSubnet("10.0.0.0", 8, "ipv4");
trustedProxies.addSubnet("172.16.0.0", 12, "ipv4");
trustedProxies.addSubnet("192.168.0.0", 16, "ipv4");
trustedProxies.addAddress("::1", "ipv6");
trustedProxies.addSubnet("fc00::", 7, "ipv6");
["173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18",
 "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
 "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22"].forEach(c => trustedProxies.addSubnet(c.split("/")[0], Number(c.split("/")[1]), "ipv4"));
["2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29",
 "2c0f:f248::/32"].forEach(c => trustedProxies.addSubnet(c.split("/")[0], Number(c.split("/")[1]), "ipv6"));

const isTrustedProxy = (peer: string | undefined): boolean => {
    if (!peer) return false;
    const ip = stripIpv6Prefix(peer);
    const family = net.isIP(ip);
    if (family === 0) return false;
    return trustedProxies.check(ip, family === 4 ? "ipv4" : "ipv6");
};
 
/**
 * Retrieves the client IP address and host from the request object.
 * @param req - The request object or IP address as a string.
 * @returns An object containing the IP address and host.
 */
const getClientInfo = (req: Request | IncomingMessage | string ): { ip: string; host: string } => {
    
    if (!isModuleEnabled("security", "")) return { ip: "", host: "" };
  
    if (typeof req === "string") {
      const ip = normalizeIp(req);
      return net.isIP(ip) ? { ip, host: "" } : { ip: "", host: "" };
    }
  
    if ("ip" in req) {
      const r = req as Request;
      // Prefer CF / Nginx single-value headers; X-Forwarded-For can be
      // rewritten by intermediate proxies and lump traffic onto a proxy IP.
      const peer = r.socket?.remoteAddress || "";
      const raw = !isTrustedProxy(peer) ? peer :
        firstForwarded(r.headers["cf-connecting-ip"]) ||
        firstForwarded(r.headers["x-real-ip"]) ||
        firstForwarded(r.headers["x-forwarded-for"]) ||
        r.ip ||
        peer;
      const ip = normalizeIp(raw);
      const rawHost = r.hostname || r.headers.host || "";
      const host    = rawHost.split(":")[0];
      if (net.isIP(ip) === 0) {
        logger.debug(`getClientInfo – invalid IP from HTTP: ${raw}`);
        return { ip: "", host };
      }
      return { ip, host };
    }

    const r = req as IncomingMessage;
    const peer = r.socket?.remoteAddress || "";
    const raw = !isTrustedProxy(peer) ? peer :
      firstForwarded(r.headers["cf-connecting-ip"]) ||
      firstForwarded(r.headers["x-real-ip"]) ||
      firstForwarded(r.headers["x-forwarded-for"]) ||
      peer;
    const ip = normalizeIp(raw);
    const rawHost = r.headers.host || "";
    const host    = rawHost.split(":")[0];
    if (net.isIP(ip) === 0) {
      logger.debug(`getClientInfo – invalid IP from WS: ${raw}`);
      return { ip: "", host };
    }
    return { ip, host };
  };
  
/**
 * The country a request comes from, as Cloudflare says it.
 * @param req - The request.
 * @returns Its two-letter code, "T1" for Tor, or "" when it isn't known: no Cloudflare in front, or a header anyone could have written.
 */
const getCountry = (req: IncomingMessage): string => {
    if (!isTrustedProxy(req.socket?.remoteAddress)) return "";
    const code = firstForwarded(req.headers["cf-ipcountry"]) || "";
    return /^([A-Z]{2}|T1)$/.test(code) && code != "XX" ? code : "";
};

// The address of every Cloudflare Worker that is not ours.
// https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip-in-worker-subrequests
const WORKERS_IP = "2a06:98c0:3600::103";

/**
 * The site a Cloudflare Worker belongs to, to tell apart the ones that share an address.
 * @param req - The request.
 * @returns Its domain, or "" when it isn't a Worker: from any other address the header could be anyone's.
 */
const getWorkerSite = (req: IncomingMessage): string => {
    if (!isTrustedProxy(req.socket?.remoteAddress) || firstForwarded(req.headers["cf-connecting-ip"]) != WORKERS_IP) return "";
    const site = (firstForwarded(req.headers["cf-worker"]) || "").toLowerCase();
    return /^[a-z0-9.-]{1,253}$/.test(site) ? site : "";
};

/**
 * Checks if an IP address is allowed to access the server. 
 * 
 * If the IP is not in the database, it will be added. If the IP is in the database, the request count will be incremented.
 * If the IP has made too many requests in a short period of time, it will be rate-limited and possibly banned.
 * 
 * @param req - The request object.
 * @param maxRequestMinute - The maximum number of requests allowed per minute. Default is 300. Optional.
 * @returns An object containing the IP address, request count, whether the IP is banned, and any comments.
 */
const isIpAllowed = async (req: Request | IncomingMessage | string, maxRequestMinute : number = 0): Promise<IpInfo> => {

    if (!isModuleEnabled("security", "")) return {ip: "", reqcount: 0, banned: false, domainId: 1, domain: "", comments: ""};

    if (maxRequestMinute === 0) maxRequestMinute = getConfig(null, ["security", "maxDefaultRequestMinute"]) || 300;

    const { ip, host } = getClientInfo(req);

     if (!ip) {
        logger.debug(`isIpAllowed - Invalid IP address: ${ip}`);
        return {ip: "", reqcount: 0, banned: true, domainId: 1, domain: "", comments: ""};
    }

    let clientDomain = await getDomainId(host);
    if (!clientDomain) {
        logger.debug(`isIpAllowed - Domain (${host}) not found for IP: ${ip}`);
        clientDomain = 1; // Default domain ID for unknown domains
    }

    const ipData = await logNewIp(ip);
    if (!ipData || ipData.dbid === "0") {
        logger.error(`isIpAllowed - Error logging IP: ${ip}`);
        return {ip: ip, reqcount: 0, banned: true, domainId: clientDomain, domain: host,  comments: ""};
    }
    const { dbid, reqcount, firstseen, lastseen, infractions, comments, checked, active } = ipData;

    // If the IP is checked we trust it like a white-list.
    if (checked === "1") {
        return { ip: ip, reqcount: Number(reqcount), banned: false, domainId: clientDomain, domain: host, comments: comments || "" };
    }

    // If the IP is not active, we consider it banned.
    if (active === "0") {
        logger.debug(`isIpAllowed - Inactive IP: ${ip}`);
        return { ip: ip, reqcount: Number(reqcount), banned: true, domainId: clientDomain, domain: host, comments: "inactive ip" };
    }

    const banned = await isAnyEntityBanned([{ id: dbid, table: "ips" }, { id: limitedBy(ip), table: "ips" }]);
    if (banned) return { ip: ip, reqcount: Number(reqcount), banned: true, domainId: clientDomain, domain: host, comments: "banned ip" };

    // Abuse prevention. Only the initial-burst check (high rate during the first
    // 15 seconds of an IP's life). The legacy lifetime counter `reqcount >
    // maxRequestMinute` was removed because reqcount is monotonic and poisons
    // any shared-egress IP (VPNs, mobile carriers, CF WARP) over time.
    //
    // It never runs: both dates are in milliseconds, so this asks for a hundred
    // requests in 15 ms. Don't just change the unit. A gallery loads 60 images a
    // page, relay messages count in the same window, a whole network can share an
    // address, and infractions add up to a permanent ban.
    const diff = Number(lastseen) - Number(firstseen);
    if (diff < 15 && lastseen !== firstseen && Number(reqcount) > (maxRequestMinute / 3)) {

        logger.debug(`isIpAllowed - Possible abuse detected from IP: ${ip} | Infraction count: ${infractions}, reqcount: ${reqcount}`);

        // Update infractions and rate-limit (soft) for 30 seconds
        await redisCore.hashSet(`ips:${ip}`, { infractions: Number(infractions) + 1 }, getConfig(null, ["redis", "expireTime"]));

        await redisCore.set(`banned:ips:${dbid}`, JSON.stringify("1"), { EX: 30 });

        // Permanent ban threshold bumped 50 -> 500. Real abusers will still
        // cross it; legit users behind shared exits won't.
        if (Number(infractions) > 500) {
            logger.info(`isIpAllowed - Banning IP due to repeated abuse: ${ip}`);
            await banEntity(Number(dbid), "ips", `Abuse prevention, reqcount: ${reqcount}, infractions: ${infractions}`);
            return { ip: ip, reqcount: Number(reqcount), banned: true, domainId: clientDomain, domain: host, comments: `banned due to repeated abuse (${infractions} infractions)` };
        }

        return { ip: ip, reqcount: Number(reqcount), banned: true, domainId: clientDomain, domain: host, comments: `rate-limited: slow down there chief (${infractions} infractions)` };
    }

    return {ip: ip, reqcount: Number(reqcount), banned, domainId: clientDomain, domain: host, comments: comments || ""};
}

/*
* Periodically save infractions from Redis to the database.
*/
// One flush at a time, 20 updates in flight and only values that changed: 500 at once
// against a pool of 20 overflowed its queue and failed web requests arriving meanwhile.
let infractionsFlushRunning = false;
const writtenInfractions: Map<string, number> = new Map();
setInterval(async () => {
  if (!isModuleEnabled("security", "")) return;
  if (infractionsFlushRunning) return;
  infractionsFlushRunning = true;

  try {
    const keys = await redisCore.scanKeys("ips:*");
    if (!keys || keys.length === 0) return;

    const hashKeys = keys.filter(k => !k.startsWith("ips:window:"));
    if (hashKeys.length === 0) return;

    if (writtenInfractions.size > 100000) writtenInfractions.clear();

    const BATCH_SIZE = 20;
    for (let i = 0; i < hashKeys.length; i += BATCH_SIZE) {
      const slice = hashKeys.slice(i, i + BATCH_SIZE);

      await Promise.all(
        slice.map(async (key) => {
          try {
            const redisData = await redisCore.hashGetAll(key);
            const dbid = redisData?.dbid;
            const infractions = Number(redisData?.infractions ?? 0);

            if (!dbid || infractions === 0) return;
            if (writtenInfractions.get(dbid) === infractions) return;

            const ok = await dbUpdate("ips", { infractions }, ["id"], [dbid]);
            if (ok) writtenInfractions.set(dbid, infractions);
            if (!ok) {
              logger.error(`ipsLib - Interval - Error processing key '${key}': Error updating IP infractions`);
            }
          } catch (error) {
            logger.error(`ipsLib - Interval - Error processing key '${key}': ${error}`);
          }
        })
      );
    }
  } catch (error) {
    logger.error(`ipsLib - Interval - Error processing IPs: ${error}`);
  } finally {
    infractionsFlushRunning = false;
  }
}, 60000); // 1 minute

/*
* Periodically persist the accumulated IP updates (batch) to the database.
*/
setInterval(async () => {

    if (!isModuleEnabled("security", "")) return;

    if (ipUpdateBatch.size === 0) return;

    for (const [dbid, update] of ipUpdateBatch.entries()) {
        try {
            const success = await dbUpdate("ips",{ firstseen: update.firstseen, lastseen: update.lastseen, reqcount: update.reqcountIncrement }, ["id"], [dbid]);
            if (success) {
                ipUpdateBatch.delete(dbid);
            } else {
                // 0 rows means the cleanup interval dropped the row; nothing to persist.
                ipUpdateBatch.delete(dbid);
                logger.debug(`ipslib - Interval - Dropping batch entry for vanished ip dbid: ${dbid}`);
            }
        } catch (error) {
            logger.error(`ipslib - Interval - Exception updating batch for IP with dbid: ${dbid}: ${error}`);
        }
    }
}, 10000); // 10 seconds


const cleanupIps = async () => {
    if (!isModuleEnabled("security", "")) return;

    try {
        const now = Date.now();
        const cleanCutoff = now - 3600000;             // 1h
        const lightInfractionCutoff = now - 7*86400000; // 7d

        const expiredIPs = await dbMultiSelect(
            ["id", "ip"], "ips",
            // An address with an active ban is never stale: its row is the only place
            // the ban's IP lives, and without it the ban can't be rebuilt in Redis
            // once the 7 day key expires.
            "checked = 0 AND ((infractions = 0 AND lastseen < ?) OR (infractions BETWEEN 1 AND 2 AND lastseen < ?)) " +
            "AND NOT EXISTS (SELECT 1 FROM banned WHERE banned.originid = CAST(ips.id AS CHAR) AND banned.origintable = 'ips' AND banned.active = 1)",
            [cleanCutoff, lightInfractionCutoff],
            false
        );
        if (expiredIPs && expiredIPs.length > 0) {
            const idsToDelete = expiredIPs.map(ip => ip.id);
            const ipsToDelete = expiredIPs.map(ip => ip.ip);
            if (idsToDelete.length === 0) return;
            // MySQL prepared statements cap placeholders at 65535, and 200k
            // concurrent Redis del() calls would also stall the event loop.
            // Walk both in fixed chunks.
            const CHUNK = 1000;
            for (let i = 0; i < idsToDelete.length; i += CHUNK) {
                await dbDelete("ips", ["id"], idsToDelete.slice(i, i + CHUNK));
            }
            for (let i = 0; i < ipsToDelete.length; i += CHUNK) {
                const slice = ipsToDelete.slice(i, i + CHUNK);
                await Promise.all(
                    slice.flatMap(ip => [
                        redisCore.del(`ips:${ip}`),
                        redisCore.del(`ips:window:${ip}`)
                    ])
                );
            }
            logger.info(`cleanupIps - Removed ${idsToDelete.length} stale IP entries`);
        }

        // Auto-decay: any IP idle 24h+ has its abuse reputation reset. Lets
        // shared-egress IPs (VPNs, WARP, mobile carriers) recover after a
        // quiet period instead of being poisoned forever.
        try {
            const decayCutoff = now - 86400000; // 24h
            const pool = await connect("cleanupIps decay");
            const [result]: any = await pool.execute(
                "UPDATE ips SET reqcount = 0, infractions = 0 WHERE lastseen < ? AND (reqcount > 0 OR infractions > 0) AND checked = 0",
                [decayCutoff]
            );
            const decayed = result?.affectedRows || 0;
            if (decayed > 0) logger.info(`cleanupIps - Decayed reqcount/infractions on ${decayed} idle IPs`);
        } catch (err) {
            logger.error(`cleanupIps - decay step failed: ${err}`);
        }

    } catch (error) {
        logger.error(`cleanupIps - Error processing IPs: ${error}`);
    }
};

/*
* Periodically clean up old IP's from database and Redis.
*/
setInterval(cleanupIps, 3600000);
setTimeout(cleanupIps, 5 * 60 * 1000);

/**
 * Adds or updates an entry in the batch for the given IP.
 * @param dbid - The IP's database ID.
 * @param oldLastseen - The previous lastseen value (used here for firstseen).
 * @param now - The new lastseen value.
 * @param increment - The number to increment the request count (default is 1).
 */
const queueIpUpdate = (dbid: string, oldLastseen: number, now: number, increment: number = 1) => {

    if (!isModuleEnabled("security", "")) return;

    if (ipUpdateBatch.has(dbid)) {
        const entry = ipUpdateBatch.get(dbid)!;
        entry.reqcountIncrement += increment;
        entry.lastseen = now; 
    } else {
        ipUpdateBatch.set(dbid, { dbid, firstseen: oldLastseen, lastseen: now, reqcountIncrement: increment });
    }
};

/**
 * Records an infraction for an IP and bans it if the threshold is exceeded.
 * The counter lives in the `ips:<ip>` Redis hash and gets persisted to the
 * `ips` table by the periodic sync (same field `infractions` used elsewhere).
 *
 * Whitelisted IPs (`checked = 1`) are not penalised — useful so that local
 * dev or trusted egress IPs don't accidentally ban themselves during tests.
 *
 * @param ip - The offending IP.
 * @param reason - Short human-readable reason (goes to logs and ban record).
 * @param banThreshold - Infractions needed to trigger a permanent ban. Default 3.
 */
const addIpInfraction = async (ip: string, reason: string, banThreshold: number = 3): Promise<void> => {

    if (!isModuleEnabled("security", "")) return;
    if (!ip) return;

    // In dev we don't want the integration test runner (all requests come
    // from the same loopback IP) to lock itself out after a handful of
    // abuse-detection tests.
    if (getConfig(null, ["environment"]) == "development") {
        logger.debug(`addIpInfraction - Skipping in development environment: ${ip} | ${reason}`);
        return;
    }

    const redisKey = `ips:${ip}`;
    const redisData = await redisCore.hashGetAll(redisKey);

    if (redisData?.checked == "1") {
        logger.debug(`addIpInfraction - Skipping trust-listed IP: ${ip} | ${reason}`);
        return;
    }

    const infractions = Number(redisData?.infractions ?? 0) + 1;

    try {
        await redisCore.hashSet(redisKey, { infractions }, getConfig(null, ["redis", "expireTime"]));
    } catch (error) {
        logger.error(`addIpInfraction - Error updating Redis counter for ${ip}: ${error}`);
        return;
    }

    logger.warn(`addIpInfraction - ${ip} | ${reason} | count: ${infractions}`);

    if (infractions >= banThreshold && redisData?.dbid) {
        logger.info(`addIpInfraction - Banning ${ip} after ${infractions} infractions: ${reason}`);
        await banEntity(Number(redisData.dbid), "ips", `${reason} (${infractions} infractions)`);
    }
};

/*
* Dev-only boot hook: ensure loopback IPs are trust-listed and not banned,
* so integration tests that hit abuse paths don't wedge themselves across
* restarts.
*/
if (getConfig(null, ["environment"]) == "development") {
    (async () => {
        for (const ip of ["127.0.0.1", "::1"]) {
            try {
                const row = await dbMultiSelect(["id"], "ips", "ip = ?", [ip], true);
                if (!row || row.length == 0) continue;
                const id = row[0].id;
                await dbUpdate("ips", { checked: 1, active: 1 }, ["id"], [id]);
                const bans = await dbMultiSelect(["id"], "banned", "originid = ? AND origintable = ? AND active = 1", [id, "ips"], false);
                for (const b of bans) {
                    await dbUpdate("banned", { active: 0 }, ["id"], [b.id]);
                }
                await redisCore.del(`banned:ips:${id}`);
                await redisCore.del(`banned:ips:${ip}`);
                logger.info(`ipsLib - Dev boot cleanup: loopback ${ip} trust-listed and unbanned`);
            } catch (error) {
                logger.warn(`ipsLib - Dev boot cleanup failed for ${ip}: ${error}`);
            }
        }
    })();
}

// Row id in `ips` for an address, created if it was never seen, so a ban has
// something to point at.
const getIpRowId = async (ip: string, comment: string): Promise<number> => {
	const existing = await dbMultiSelect(["id"], "ips", "ip = ?", [ip], true);
	if (existing.length > 0) return Number(existing[0].id);
	const now = Math.floor(Date.now() / 1000);
	return await dbInsert("ips", ["ip", "firstseen", "lastseen", "comments"], [ip, now, now, comment]);
};

// Sizes logged by lib/diagnostics.ts, to see what grows.
registerGauge("ips.batch", () => ipUpdateBatch.size);

export { getClientInfo, getCountry, getWorkerSite, isIpAllowed, addIpInfraction, getIpRowId };