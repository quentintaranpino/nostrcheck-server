import express, { Application} from "express";
import { getRelayStatus, handleNIP86, handleWebSocketMessage, sendAuthChallenge } from "../controllers/relay.js";
import { closeNegSessions } from "../lib/nostr/NIP77.js";
import WebSocket, { WebSocketServer, RawData } from "ws";
import { IncomingMessage } from "http";
import { logger } from "../lib/logger.js";
import { removeAllSubscriptions, subscriptions } from "../lib/relay/core.js";
import { noteConnection } from "../lib/relay/usage.js";
import { Server } from "http";
import { limiter } from "../lib/security/core.js";
import { NIP11Data } from "../controllers/nostr.js";
import { ExtendedWebSocket } from "../interfaces/relay.js";
import { loadRelayPage, getRelayNotesAPI, getRelayStatsAPI } from "../controllers/frontend.js";
import { getClientInfo, getCountry, getWorkerSite, isIpAllowed } from "../lib/security/ips.js";
import { getConfig } from "../lib/config/core.js";

export let wss: WebSocketServer;

export function getWSS(): WebSocketServer {
  if (!wss) {
    wss = new WebSocketServer({
      noServer: true,
      maxPayload: Math.ceil(Number(getConfig(null, ["relay", "limitation", "max_message_length"])) * 1.5) || 524288,
      perMessageDeflate: {
        zlibDeflateOptions: { level: 2 },
        zlibInflateOptions: { chunkSize: 1024 * 8 },
        clientNoContextTakeover: true,
        threshold: 2048,
        serverNoContextTakeover: true,
      }
    });
  }
  return wss;
}

export const loadRelayRoutes = (app: Application, version:string, httpServer : Server): void => {

  if (version != "v2")  return;

  function heartbeat(this: ExtendedWebSocket) {
    this.isAlive = true;
  }

  wss = getWSS();

  httpServer.on("upgrade", async (req, socket, head) => {

    // A rejection here used to leave the socket open with nobody answering it.
    let ipInfo;
    try {
      ipInfo = await isIpAllowed(req, getConfig(getClientInfo(req).host, ["security", "relay", "maxMessageMinute"]));
    } catch (error) {
      logger.error(`relay upgrade - Error checking IP: ${error}`);
      socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      socket.destroy();
      return;
    }
    (req as any)._ipInfo = ipInfo;
    if (ipInfo.banned) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    if (req.url === "/api/v2/relay" || req.url === "/api/v2/relay/" || req.url === "/relay" || req.url === "/relay/" || req.url === "/") {
      wss.handleUpgrade(req, socket, head, ws =>
        wss.emit("connection", ws, req)
      );
    } else {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
    }
  });

  wss.on("connection", async (socket: ExtendedWebSocket, req: IncomingMessage) => {

    socket.isAlive = true;
    socket.on("pong", heartbeat.bind(socket));

    socket.country = getCountry(req);
    socket.worker = getWorkerSite(req);
    const clientInfo = getClientInfo(req);
    logger.info("New WebSocket connection | IP:", clientInfo.ip, "| User-Agent:", req.headers["user-agent"]);
    socket.reqInfo = (req as any)._ipInfo;

    if (!socket.reqInfo || socket.reqInfo.banned) {
      removeAllSubscriptions(socket, 1008); 
      socket.send(JSON.stringify(["NOTICE", socket.reqInfo?.comments]));
      socket.terminate();
      return;
    }

    noteConnection(socket, req);

    // NIP-42: a relay that announces auth_required sends the challenge right away.
    if (getConfig(socket.reqInfo.domain, ["relay", "limitation", "auth_required"]) === true) {
      sendAuthChallenge(socket).catch(error => logger.debug(`relay connection - Could not send the AUTH challenge: ${error}`));
    }

    socket.on("message", async (data: RawData) => {
      try {
        await handleWebSocketMessage(socket, data, req);
      } catch (error) {
        logger.error("Error handling message:", error);
      }
    });
  
    socket.on("close", (code, reason) => {
      logger.debug(`Socket closed | Code: ${code} | Reason: ${reason.toString()}`);
      removeAllSubscriptions(socket, 1000);
      closeNegSessions(socket);
    });
  
    socket.on("error", (err: Error) => {
      const code = (err as { code?: string }).code || "unknown";
      logger.debug(`Socket error | Code: ${code} | Reason: ${err.message}`);
      removeAllSubscriptions(socket, 1011);
    });

    
  });

  // Relay & NIP 11 info
  app.get([`/api/v2/relay`, `/relay`], limiter(), (req, res) => {
    const acceptHeader = req.headers['accept'] || '';

    // Redirect relay subdomain requests for frontend.
    if ( req.hostname.startsWith("relay.") && !acceptHeader.includes("application/nostr+json")) {
      return res.redirect(301, `https://${req.hostname.replace(/^relay\./, "")}/relay`);
    }

    // Serve relay frontend 
    if (!acceptHeader.includes('application/nostr+json')) {
      return loadRelayPage(req,res,version);
    }

    return NIP11Data(req, res);
  });


  // NIP-86 relay management API, on the relay URL (relay.<host>/ is proxied to /api/v2/relay/).
  // The content type is checked by hand: type-is doesn't match application/nostr+json+rpc.
  app.post([`/api/v2/relay`, `/relay`], limiter(), (req, res, next) => {
    if (!(req.headers["content-type"] || "").startsWith("application/nostr+json+rpc")) {
      return res.status(415).send({ error: "use Content-Type: application/nostr+json+rpc" });
    }
    next();
  }, express.text({ type: () => true, limit: "64kb" }), handleNIP86);

  // Get Relay status
  app.get("/api/v2/relay/status", limiter(), (req, res) => getRelayStatus(req, res, wss));

  // Public notes feed
  app.get("/api/v2/relay/notes", limiter(60), getRelayNotesAPI);

  // Live KPIs for the relay hero (polled every ~15s by the frontend)
  app.get("/api/v2/relay/stats", limiter(60), getRelayStatsAPI);

  // Close dead connections
  setInterval(() => {
    wss.clients.forEach((ws) => {
      const extendedWs = ws as ExtendedWebSocket;
      if (!extendedWs.isAlive) {
        extendedWs.terminate();
      } else {
        extendedWs.isAlive = false;
        extendedWs.ping();
      }
    });
    // Safety net: subscriptions of sockets that are already gone
    for (const socket of subscriptions.keys()) {
      if (socket.readyState === WebSocket.CLOSED) subscriptions.delete(socket);
    }
  }, 60 * 1000); // 1 minute

};

