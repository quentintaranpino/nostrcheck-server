import type { Socket } from "net";
import WebSocket from "ws";

import { logger } from "../logger.js";
import { ExtendedWebSocket, MetadataEvent, WSConnectionBucket } from "../../interfaces/relay.js";
import { getConfig } from "../config/core.js";
import { registerGauge } from "../diagnostics.js";
import { noteReply } from "./usage.js";

const subscriptions: Map<ExtendedWebSocket, Map<string, (event: MetadataEvent) => void>> = new Map();

/**
 * Add a subscription to a client socket
 * @param subId Subscription ID
 * @param socket Client socket
 * @param listener Event listener
 * @returns Whether the subscription is open
 */
const addSubscription = (subId: string, socket: ExtendedWebSocket, listener: (event: MetadataEvent) => void): boolean => {
  // A REQ can finish after its socket closed: the close handler already ran, so an
  // entry added now would never be removed.
  if (socket.readyState !== WebSocket.OPEN) return false;

  if (!subscriptions.has(socket)) {
    subscriptions.set(socket, new Map());
  }

  const clientSubscriptions = subscriptions.get(socket);
  if (!clientSubscriptions) {
    return false;
  }

  if (clientSubscriptions.has(subId)) {
    clientSubscriptions.delete(subId);
  }

  const max_subscriptions = getConfig(socket.reqInfo.domain,["relay","limitation","max_subscriptions"]);
  if (clientSubscriptions.size >= max_subscriptions) {
    logger.debug(`addSubscription - Subscription limit reached: ${max_subscriptions} | IP:`, socket.url);
    socketReply(socket, ["CLOSED", subId, "blocked: subscription limit reached"]);
    return false;
  }

  clientSubscriptions.set(subId, listener);
  return true;

};

/**
 * Remove a subscription from a client socket
 * @param subId Subscription ID
 * @param socket Client socket
 */
const removeSubscription = (subId?: string, socket?: ExtendedWebSocket) => {
  
  if (!socket || !subscriptions.has(socket))    return;
  const clientSubscriptions = subscriptions.get(socket);
  if (!clientSubscriptions)   return;

  try {
      if (subId) {
        if (clientSubscriptions.has(subId)) {
          clientSubscriptions.delete(subId);
          logger.debug(`removeSubscription - Subscription closed: ${subId}`);
        }

        if (clientSubscriptions.size === 0) {
          subscriptions.delete(socket);
        }
      } else {
        clientSubscriptions.forEach((_, id) => {
          logger.debug(`removeSubscription - Subscription closed: ${id}`);
          socket.send(JSON.stringify(["CLOSED", id, "Connection closed"]));
        });
        subscriptions.delete(socket);
      }
  } catch (error) {
      logger.error(`removeSubscription - Error closing subscriptions: ${subId} with error: ${error}`);
  }
};

/**
 * Remove all subscriptions from a client socket
 * @param socket Client socket
 * @param closeCode Close code for the socket
 */
const removeAllSubscriptions = (socket: ExtendedWebSocket, closeCode = 1000): void => {
  const clientSubs = subscriptions.get(socket);
  if (clientSubs) {
    clientSubs.forEach((_, subId) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(["CLOSED", subId, "Subscription forcibly closed"]));
      }
      logger.debug(`removeAllSubscriptions – sub ${subId} closed, IP: ${socket.reqInfo.ip}`);
    });
    subscriptions.delete(socket);
  }

  logger.debug("removeAllSubscriptions – all subs closed", {
    readyState: socket.readyState,
    ip        : socket.reqInfo.ip,
  });

  if (socket.readyState !== WebSocket.CLOSED && socket.readyState !== WebSocket.CLOSING) {
    socket.close(closeCode, "All subscriptions removed");
  }
};

// A client that takes nothing of what waits for it in this time is hung up on. A slow one
// that keeps reading has all the time it needs.
const SEND_STALL_MS = 20 * 1000;
// Unsent bytes after which a client is considered gone.
const LIVE_BUFFER_MAX = 8 * 1024 * 1024;

/**
 * Safely send a message to a WebSocket, ensuring the socket is open and not overloaded. It
 * waits for the client, so it is for answers that go at the pace of whoever reads them: an
 * event being published is answered with socketReply.
 * @param ws The WebSocket to send the message to.
 * @param payload The message payload to send.
 * @param isWanted Whether the client still wants it. Once it doesn't, there is no more waiting.
 * @param highWaterMark The maximum buffered amount before pausing sends (default: 1MB).
 * @returns A promise that resolves to true if the message was sent successfully, false otherwise.
 */
const socketSafeSend = async (ws: ExtendedWebSocket, payload: any, isWanted: () => boolean = () => true, highWaterMark = 1 << 20): Promise<boolean> => {

  const sleep = (ms: number) => new Promise(res => setTimeout(res, ms));

  if (ws.readyState !== WebSocket.OPEN) return false;
  noteReply(ws, payload, true);

  let waiting = ws.bufferedAmount;
  let readAt = Date.now();
  const isStalled = (): boolean => {
    if (ws.bufferedAmount < waiting) readAt = Date.now();
    waiting = ws.bufferedAmount;
    if (Date.now() - readAt < SEND_STALL_MS) return false;
    logger.debug(`socketSafeSend - Client not reading, closing connection | IP: ${ws.reqInfo?.ip}`);
    ws.terminate();
    return true;
  };

  while (ws.bufferedAmount > highWaterMark) {
    if (ws.readyState !== WebSocket.OPEN || !isWanted() || isStalled()) return false;
    await sleep(8);
  }

  const data = typeof payload === "string" ? payload : JSON.stringify(payload);

  return new Promise<boolean>(resolve => {
    let timer: NodeJS.Timeout | undefined;
    const end = (sent: boolean): void => { clearTimeout(timer); resolve(sent); };
    const check = (): void => {
      if (ws.readyState !== WebSocket.OPEN || !isWanted() || isStalled()) return end(false);
      timer = setTimeout(check, 1000);
    };
    ws.send(data, (err?: Error) => end(!err));
    waiting = ws.bufferedAmount;
    timer = setTimeout(check, 1000);
  });
}

// How much of an answer goes in one write: events, or characters if it gets there first.
const SEND_GROUP_EVENTS = 100;
const SEND_GROUP_SIZE = 128 * 1024;

/**
 * Send several messages in a single write to the network. Waits for the client like
 * socketSafeSend, once for all of them.
 * @param payloads The messages, already written as JSON.
 * @returns False when the client is not there any more, doesn't want them or reads nothing.
 */
const socketSendMany = async (ws: ExtendedWebSocket, payloads: string[], isWanted: () => boolean = () => true): Promise<boolean> => {
  if (payloads.length === 0) return true;
  if (ws.readyState !== WebSocket.OPEN) return false;
  const raw = (ws as unknown as { _socket?: Socket })._socket;
  raw?.cork();
  let last: Promise<boolean>;
  try {
    for (const payload of payloads.slice(0, -1)) ws.send(payload, () => {});
    last = socketSafeSend(ws, payloads[payloads.length - 1], isWanted);
  } finally {
    raw?.uncork();
  }
  return last;
};

/**
 * Send the short answer to something a client published, without waiting for it to be read:
 * these go out from the queue everybody's events share.
 * @returns False when the client is not there any more, or reads nothing and was hung up on.
 */
const socketReply = (ws: ExtendedWebSocket, payload: unknown[]): boolean => {
  if (ws.readyState !== WebSocket.OPEN) return false;
  if (ws.bufferedAmount > LIVE_BUFFER_MAX) {
    logger.debug(`socketReply - Client not reading, closing connection | IP: ${ws.reqInfo?.ip}`);
    ws.terminate();
    return false;
  }
  // A NOTICE sent this way always has its OK behind.
  noteReply(ws, payload);
  ws.send(JSON.stringify(payload), () => {});
  return true;
}

/**
 * Tell every open subscription about an event. One that fails does not keep it from the rest.
 * @param event The event, as it was accepted.
 * @param tenantid Only the clients of this tenant (isolated mode).
 */
const tellSubscribers = (event: MetadataEvent, tenantid?: number): void => {
  subscriptions.forEach((clientSubscriptions, ws) => {
    if (tenantid !== undefined && ws.reqInfo.domainId !== tenantid) return;
    clientSubscriptions.forEach((listener, subId) => {
      try {
        listener(event);
      } catch (error) {
        logger.error(`tellSubscribers - Subscription ${subId} failed with event ${event.id}: ${error}`);
      }
    });
  });
}

/**
 * Check and enforce rate limiting for WebSocket connections based on a token bucket algorithm.
 * @param key Unique identifier for the client (e.g., IP address).
 * @param ratePerSec Tokens given back per second, fractions included.
 * @param burst Maximum number of tokens a client can save up.
 * @param cost Tokens this message takes. One token left is enough, the rest is owed.
 * @returns Whether the message is allowed, and the messages refused since the bucket was last full.
 */
const buckets = new Map<string, WSConnectionBucket>();
const checkWSConnectionRate = (key: string, ratePerSec: number, burst: number, cost = 1) => {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b) { b = { tokens: burst, lastRefill: now, overflows: 0, lastSeen: now }; buckets.set(key, b); }
  b.tokens = Math.min(b.tokens + (now - b.lastRefill) / 1000 * ratePerSec, burst);
  b.lastRefill = now;
  b.lastSeen = now;
  if (b.tokens >= burst) b.overflows = 0;
  if (b.tokens >= 1) { b.tokens -= cost; return { ok: true, overflows: b.overflows }; }
  b.overflows += 1;  return { ok: false, overflows: b.overflows };
}

/**
 * What the rate limit counts: an address, or a site when it is one of the Workers of Cloudflare.
 * @param socket Client socket
 */
const getRateKey = (socket: ExtendedWebSocket): string => socket.worker ? `${socket.reqInfo.ip} ${socket.worker}` : socket.reqInfo.ip;

/**
 * Take extra tokens for a message that turned out to be expensive after it was let in.
 * @param key The same key given to checkWSConnectionRate.
 * @param cost Tokens to take.
 */
const chargeWSConnection = (key: string, cost: number): void => {
  const b = buckets.get(key);
  if (b) b.tokens -= cost;
}

// Clean up old buckets
setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [k, v] of buckets) if (v.lastSeen < cutoff) buckets.delete(k);
}, 5 * 60 * 1000);

// Sizes logged by lib/diagnostics.ts, to see what grows.
registerGauge("relay.sockets", () => subscriptions.size);
registerGauge("relay.socketsClosed", () => { let n = 0; for (const socket of subscriptions.keys()) if (socket.readyState !== WebSocket.OPEN) n++; return n; });
registerGauge("relay.subs", () => { let n = 0; for (const subs of subscriptions.values()) n += subs.size; return n; });
registerGauge("relay.rateBuckets", () => buckets.size);

export {LIVE_BUFFER_MAX, SEND_GROUP_EVENTS, SEND_GROUP_SIZE, socketSendMany, socketReply, tellSubscribers, subscriptions, addSubscription, removeSubscription, removeAllSubscriptions, socketSafeSend, getRateKey, checkWSConnectionRate, chargeWSConnection};