import WebSocket, { WebSocketServer } from "ws";
import { Event, Filter, matchFilter } from "nostr-tools";
import { Request, Response } from "express";

import { subscriptions, addSubscription, removeAllSubscriptions, removeSubscription, socketSafeSend, socketSendMany, SEND_GROUP_EVENTS, SEND_GROUP_SIZE, socketReply, tellSubscribers, LIVE_BUFFER_MAX, getRateKey, checkWSConnectionRate, chargeWSConnection } from "../lib/relay/core.js";
import { compressEvent, expandEvent, fillEventMetadata, getEventById, getEventsByTimerange, validateFilter, parseRelayMessage, getChunkSize, filterEarlyDiscard } from "../lib/relay/utils.js";
import { forgetDeletedRows, restoreTarget, ARCHIVE_MAX_LIMIT, isArchiveFilterExact, getDTag, deactivateSupersededDB, deleteAddressDB, isEventDeletedDB, getArchivedEventsDB, getEventsByIdDB, hasEventsReceivedDB, getNewestReplaceableDB, getReplaceableIds, indexReplaceable, initEvents, getEventStateDB, vanishPubkeyDB, getVanishedUntil, getGiftWrapIdsDB } from "../lib/relay/database.js";

import { isEventValid } from "../lib/nostr/core.js";
import { logger } from "../lib/logger.js";
import { getClientInfo, isIpAllowed } from "../lib/security/ips.js";
import { isEntityBanned } from "../lib/security/banned.js";
import { isAddressable, isEphemeral, isReplaceable } from "../lib/nostr/NIP01.js";
import { askPlugins, tellPlugins } from "../lib/plugins/core.js";
import { checkPow } from "../lib/nostr/NIP13.js";
import { hasCommentRootScope } from "../lib/nostr/NIP22.js";
import { getDeletionTargets, getEventAddress, getGiftWrapRecipients } from "../lib/nostr/NIP09.js";
import { keepAnswer, keptAnswers } from "../lib/relay/answers.js";
import { rememberDeletion } from "../lib/relay/deletions.js";
import { isVanishForRelay, normalizeRelayUrl } from "../lib/nostr/NIP62.js";
import { getLocalVanish, rememberVanish } from "../lib/relay/vanish.js";
import { allowedTags, EventIndex, eventStore, ExtendedWebSocket, MetadataEvent, RelayStatusMessage, StoredEventsResult } from "../interfaces/relay.js";
import { isBase64 } from "../lib/utils.js";
import { noteEvent, noteMessage } from "../lib/relay/usage.js";
import { getRelayBans, isRelayHidden, unhideRelayEvents } from "../lib/relay/bans.js";
import { handleNegClose, handleNegMsg, handleNegOpen } from "../lib/nostr/NIP77.js";
import { handleCount } from "../lib/nostr/NIP45.js";
import { getAuthPayloadTag, runMethod } from "../lib/nostr/NIP86.js";
import { getFormerMembers, isRelayMember, redeemClaim, setRelayMember } from "../lib/relay/members.js";
import { MEMBERSHIP_LIST_KIND, getMembershipList } from "../lib/nostr/NIP43.js";
import { hasAccount } from "../lib/accounts.js";
import { AuthEvent, PRIVATE_KINDS } from "../interfaces/nostr.js";
import { dbUpdate } from "../lib/database/core.js";
import { enqueueRelayTask, getEvents, getPendingHeavyTasks, getPendingLightTasks, getRelayHeavyWorkerLength, getRelayLightWorkerLength, getRelayQueueLength, relayWorkers } from "../lib/relay/workers.js";
import { parseAuthHeader } from "../lib/authorization.js";
import { startTagBackfill } from "../lib/relay/tagbackfill.js";
import { acceptEvent, getIsolatedTenants, initRelayStore, isStoreOnly, startStoreOnly, isInRelayStore, recoverFromStore, sampleReqFilters, isServingFromStore, queryRelayStore, shadowCompareReq, shadowDeleteEvents, shadowPutEvents, shadowVanishPubkey } from "../lib/relay/store/shadow.js";
import { startAutoImport } from "../lib/relay/store/autoimport.js";
import { StoreQueryOptions } from "../interfaces/relaystore.js";
import { IpInfo } from "../interfaces/security.js";
import { getConfig, isOwnHost, isModuleEnabled, toConfigList } from "../lib/config/core.js";
import { matchesSearch, parseSearch } from "../lib/nostr/NIP50.js";
import { IncomingMessage } from "http";
import { initRedis } from "../lib/redis/client.js";
import crypto from "crypto";

const redisCore = await initRedis(0, false);

// LMDB store (relay.storage): written next to the current engine; in "lmdb" mode it answers
// the clients. Opened first: what a crash left only in it has to be in MySQL before the load.
initRelayStore(hasEventsReceivedDB);
await recoverFromStore(restoreTarget, vanishPubkeyDB);
await startStoreOnly();
await initEvents();
// Events from before the store, brought in by themselves once the load has ended.
if (isModuleEnabled("relay", "")) startAutoImport(() => eventStore.relayEventsLoaded);
// Old tag rows get their created_at in the background, once the store has loaded.
if (!isStoreOnly()) startTagBackfill();
// NIP-42: every pubkey a connection authenticated as (a client may send several AUTH).
const authSessions: WeakMap<WebSocket, Set<string>> = new WeakMap();
const isAuthed = (socket: WebSocket): boolean => (authSessions.get(socket)?.size ?? 0) > 0;
const isAuthedAs = (socket: WebSocket, pubkey: string): boolean => authSessions.get(socket)?.has(pubkey) == true;

// Membership is checked on AUTH, and it can end while the connection is open: on relays for
// members only, a connection without one left is closed. Relays open to everyone cost no query.
const authedSockets: Set<ExtendedWebSocket> = new Set();
const MEMBERS_CHECK_MS = 30 * 1000;
const closeFormerMembers = async (): Promise<void> => {
  const byPubkey = new Map<string, ExtendedWebSocket[]>();
  for (const socket of authedSockets) {
    if (socket.readyState !== WebSocket.OPEN) {
      authedSockets.delete(socket);
      continue;
    }
    if (getConfig(socket.reqInfo.domain, ["relay", "limitation", "auth_required"]) !== true) continue;
    for (const pubkey of authSessions.get(socket) ?? []) byPubkey.set(pubkey, [...(byPubkey.get(pubkey) ?? []), socket]);
  }
  const former = await getFormerMembers([...byPubkey.keys()]);
  for (const pubkey of former ?? []) {
    for (const socket of byPubkey.get(pubkey) ?? []) {
      authSessions.get(socket)?.delete(pubkey);
      if (isAuthed(socket)) continue;
      logger.debug(`closeFormerMembers - ${pubkey} is not a member any more, closing its connection | IP:`, socket.reqInfo.ip);
      removeAllSubscriptions(socket, 1008);
    }
  }
};
setInterval(() => { closeFormerMembers().catch(error => logger.error(`closeFormerMembers - Error: ${error}`)); }, MEMBERS_CHECK_MS).unref();

// The isolated relays on this server: a client of another one gets nothing from them.
const getOtherTenants = (socket: ExtendedWebSocket): number[] =>
  getIsolatedTenants().filter(id => id !== Number(socket.reqInfo.domainId));

// Direct messages and gift wraps are only served to the parties of the message, once they have
// authenticated (NIP-42).
const canReadEvent = (socket: ExtendedWebSocket, event: Event): boolean => {
  if (isRelayHidden(event)) return false;
  // Deletions (NIP-09/62, replaced versions) wait in pendingDelete for the worker, which
  // doesn't run while the store loads after a restart: hide them from the moment they land.
  if (eventStore.pendingDelete?.has(event.id)) return false;
  if (!PRIVATE_KINDS.has(event.kind)) return true;
  const authed = authSessions.get(socket);
  if (!authed || authed.size == 0) return false;
  if (event.kind == 4 && authed.has(event.pubkey)) return true;
  return event.tags.some(tag => tag[0] == "p" && authed.has(tag[1]));
};

// The same rule for the LMDB store reader, which applies it in its worker: who is reading,
// the bans, and the deletions that have not reached the store yet.
const getStoreVisibility = (socket: ExtendedWebSocket): StoreQueryOptions =>
  ({ visibility: true, authed: [...(authSessions.get(socket) || [])], excludeTenants: getOtherTenants(socket), ...getRelayBans() });

// NIP-43: join (28934) and leave (28936) requests carry their own signature, so they get past
// auth_required; so do REQs that only ask for the membership list or roles, so a client can see
// whether it is a member before it authenticates.
const MEMBERSHIP_REQUEST_KINDS = new Set([28934, 28936]);
const MEMBERSHIP_INFO_KINDS = new Set([MEMBERSHIP_LIST_KIND, 33534]);
const MEMBERSHIP_REQUEST_WINDOW = 300;
const isMembershipMessage = (type: unknown, args: unknown[]): boolean => {
  // NIP-62: relays that restrict who can post MUST still take requests to vanish.
  if (type === "EVENT") return MEMBERSHIP_REQUEST_KINDS.has((args[0] as Event)?.kind) || (args[0] as Event)?.kind === 62;
  if (type === "REQ" || type === "COUNT") {
    const filters = args.slice(1) as Filter[];
    return filters.length > 0 && filters.every(f => Array.isArray(f?.kinds) && f.kinds.length > 0 && f.kinds.every(kind => MEMBERSHIP_INFO_KINDS.has(kind)));
  }
  return false;
};

// The challenge stays valid for the whole connection (NIP-42), so it is created once.
const sendAuthChallenge = async (socket: ExtendedWebSocket): Promise<void> => {
  if (!socket.challenge) socket.challenge = crypto.randomBytes(32).toString("hex");
  await socketSafeSend(socket, ["AUTH", socket.challenge]);
};

// Events that only pass by aren't stored, so a copy looks new and went out again to everybody.
// Apps send them to several of our addresses at once: the ones just sent are remembered. Only
// for seconds, an app sends the same one again when who it is for wasn't connected.
const PASSING_MEMORY_MS = 10000;
const passedEvents = new Map<string, number>();
const isJustPassed = (key: string): boolean => Date.now() - (passedEvents.get(key) ?? 0) < PASSING_MEMORY_MS;
const rememberPassed = (key: string): void => {
  const now = Date.now();
  // The oldest go first.
  for (const [old, time] of passedEvents) {
    if (now - time < PASSING_MEMORY_MS) break;
    passedEvents.delete(old);
  }
  passedEvents.delete(key);
  passedEvents.set(key, now);
};

// Rate limit: the type of a message is read from its first bytes, so a flood is refused
// without parsing it. The expensive ones take more than one token.
const MESSAGE_COST: Record<string, number> = { "COUNT": 5, "NEG-OPEN": 10 };
// Extra tokens for a REQ that memory lookups can't answer and goes to the worker pool.
const SCAN_COST = 2;
// The same for one the LMDB store took long to answer: a token for each of these, up to a cap.
const STORE_COST_MS = 250;
const STORE_COST_MAX = 8;
// What a client is told when the LMDB store leaves its event out.
const STORE_REFUSALS: Record<string, string> = {
  superseded: "duplicate: a newer version of this event is already stored",
  deleted: "blocked: this event was deleted by its author",
  vanished: "blocked: this pubkey asked to vanish, events up to that request are not accepted",
  expired: "invalid: event is expired",
};
// Refused messages, without a pause long enough to fill the bucket, before hanging up.
const FLOOD_MAX = 300;
const RATE_LIMITED_REASON = "rate-limited: too many messages";
// Events waiting for their turn. Past this the relay is not keeping up.
const MAX_QUEUED_EVENTS = 5000;

const getMessageType = (data: WebSocket.RawData): string => {
  if (!Buffer.isBuffer(data)) return "";
  return /^\s*\[\s*"([A-Z-]{1,10})"/.exec(data.toString("latin1", 0, 64))?.[1] ?? "";
};

// The answer a refused message is owed (NIP-01, NIP-42, NIP-45, NIP-77), whatever its size:
// without it the client keeps waiting for an OK or an EOSE that never comes.
const refusedReply = (type: string, data: WebSocket.RawData, reason: string): unknown[] => {
  const notice = ["NOTICE", reason];
  if (!Buffer.isBuffer(data)) return notice;
  if (type == "EVENT" || type == "AUTH") {
    // Quotes inside a content are escaped, so this only matches a key of the event.
    const id = /"id"\s*:\s*"([0-9a-f]{64})"/.exec(data.toString("latin1"))?.[1];
    return id ? ["OK", id, false, reason] : notice;
  }
  const quotedId = /^\s*\[\s*"[A-Z-]+"\s*,\s*("(?:[^"\\]|\\.)*")/.exec(data.toString("utf8", 0, 1024))?.[1];
  if (!quotedId) return notice;
  try {
    const subId = JSON.parse(quotedId);
    if (type == "REQ" || type == "COUNT") return ["CLOSED", subId, reason];
    if (type == "NEG-OPEN" || type == "NEG-MSG") return ["NEG-ERR", subId, reason];
  } catch { /* not a valid string */ }
  return notice;
};

// REQs being answered, by subscription id. A CLOSE, or another REQ with the same id, that
// arrives meanwhile takes the entry away: the older one then stops and never goes live.
const openRequests: WeakMap<WebSocket, Map<string, object>> = new WeakMap();

const handleWebSocketMessage = async (socket: ExtendedWebSocket, data: WebSocket.RawData, req: IncomingMessage) => {

  noteMessage(socket);

  // Check if the WS connection is rate limited
  if (!socket.reqInfo) socket.reqInfo = await isIpAllowed(req, getConfig(getClientInfo(req).host, ["security","relay","maxMessageMinute"]));
  const maxMessageMinute = Number(getConfig(socket.reqInfo.domain, ["security","relay", "maxMessageMinute"])) || 600;
  const ratePerSec = Math.max(1, maxMessageMinute / 60);
  // An app asks for everything it shows as soon as it opens: that goes at once, the rest by the minute.
  const burst = Math.max(ratePerSec, Number(getConfig(socket.reqInfo.domain, ["security", "relay", "maxMessageBurst"])) || 300);
  const messageType = getMessageType(data);
  // Closing frees resources, so it is free and goes through even over the limit: dropped, the
  // subscription stayed open and kept receiving events.
  const isClosing = messageType == "CLOSE" || messageType == "NEG-CLOSE";
  // No IP means the security module is off: everyone would share one bucket.
  const { ok, overflows } = socket.reqInfo.ip == ""
    ? { ok: true, overflows: 0 }
    : checkWSConnectionRate(getRateKey(socket), ratePerSec, burst, isClosing ? 0 : MESSAGE_COST[messageType] ?? 1);
  if (!ok && overflows >= FLOOD_MAX) {
    logger.debug(`handleWebSocketMessage - Message flood, closing connection | IP: ${socket.reqInfo.ip}`);
    removeAllSubscriptions(socket, 1008);
    return;
  }
  if (!ok && !isClosing) {
    // Never waits for a client that doesn't read: one waiting reply per message added up.
    if (socket.bufferedAmount < (1 << 20)) void socketSafeSend(socket, refusedReply(messageType, data, RATE_LIMITED_REASON));
    if (overflows === 1 || overflows % 5 === 0) {
      socket.reqInfo = await isIpAllowed(req, maxMessageMinute); 
      if (socket.reqInfo.banned) {
        await socketSafeSend(socket, ["NOTICE", socket.reqInfo?.comments || "forbidden"]);
        removeAllSubscriptions(socket, 1008);
        return;
      }
    }
    return;
  }

  // Check if current module is enabled
  if (!isModuleEnabled("relay", socket.reqInfo.domain)) {
    logger.debug(`handleWebSocketMessage - Attempt to access a non-active module: relay | IP: ${socket.reqInfo.ip}`);
    await socketSafeSend(socket, ["NOTICE", "blocked: relay module is not active"]);
    removeAllSubscriptions(socket, 1003);
    return;
  }

  try {

    // Check max message length
    const max_message_length = Number(getConfig(socket.reqInfo.domain, ["relay", "limitation", "max_message_length"])) || 256000;
    const chunkLen = (b: unknown) => Buffer.isBuffer(b) ? b.length : b instanceof ArrayBuffer ? b.byteLength : 0;
    const messageSize =
      Buffer.isBuffer(data)       ? data.length :
      Array.isArray(data)         ? data.reduce((n, b) => n + chunkLen(b), 0) :
      data instanceof ArrayBuffer ? data.byteLength :
      typeof data === "string"    ? Buffer.byteLength(data, "utf8") :
      null;

    if (messageSize === null) {
      await socketSafeSend(socket, ["NOTICE", "error: unsupported data"]);
      logger.debug(`handleWebSocketMessage - Unsupported data: ${typeof data}`);
      socket.close(1003, "error: unsupported data");
      return; 
    }

    if (messageSize > max_message_length) {
      await socketSafeSend(socket, ["NOTICE", "error: message too large"]);
      logger.debug(`handleWebSocketMessage - Message too large: ${messageSize}B (limit ${max_message_length}B)`);
      socket.close(1009, "message too large");
      return;
    }

    // Parse message
    const message = parseRelayMessage(data);
    if (!message) {
      // The connection stays: closing it took the client's good subscriptions away too.
      logger.debug(`handleWebSocketMessage - Invalid message: ${messageType}`);
      await socketSafeSend(socket, refusedReply(messageType, data, "invalid: malformed message"));
      return;
    }

    const [type, ...args] = message;

    // Auth required (NIP-42)
    if (type === "AUTH") {
      await handleAuthMessage(socket, ["AUTH", args[0] as AuthEvent]);
      return;
    }
    const authRequired = getConfig(socket.reqInfo.domain, ["relay","limitation","auth_required"]);
    if (authRequired === true && !isAuthed(socket) && !isMembershipMessage(type, args)) {
      if (!socket.challenge) await sendAuthChallenge(socket);
      const reason = "auth-required: this relay requires authentication";
      if (type === "EVENT" && typeof (args[0] as Event)?.id === "string") await socketSafeSend(socket, ["OK", (args[0] as Event).id, false, reason]);
      if ((type === "REQ" || type === "COUNT") && typeof args[0] === "string") await socketSafeSend(socket, ["CLOSED", args[0], reason]);
      if (type === "NEG-OPEN" && typeof args[0] === "string") await socketSafeSend(socket, ["NEG-ERR", args[0], reason]);
      return;
    }

    switch (type) {
      case "EVENT" : {
          if (getRelayQueueLength() >= MAX_QUEUED_EVENTS) {
            logger.debug(`handleWebSocketMessage - Relay queue limit reached: ${getRelayQueueLength()}`);
            socketReply(socket, ["OK", (args[0] as Event).id, false, "rate-limited: relay is busy, try again later"]);
            break;
          }
          const task = await enqueueRelayTask({fn: handleEvent, args: [socket, args[0] as Event]});
          // The queue hands back what the handler threw. NIP-01: every EVENT gets its OK.
          if (task.result instanceof Error) {
            await socketSafeSend(socket, ["OK", (args[0] as Event).id, false, "error: could not process the event, try again later"]);
          }
          if (!task.enqueued) {
            await socketSafeSend(socket, ["OK", (args[0] as Event).id, false, "error: could not process the event, try again later"]);
          }
        break;
      }

      case "REQ":
      case "COUNT": {
        const filters: Filter[] = args.slice(1) as Filter[];
        try {
          if (typeof args[0] === "string") {
              await handleReqOrCount(socket, args[0], filters, type);
          } else {
              logger.debug(`handleWebSocketMessage - Invalid subscription ID: ${args[0]}`);
              await socketSafeSend(socket, ["NOTICE", "error: invalid subscription ID"]);
          }
        } catch (error) {
          logger.error(`handleWebSocketMessage - Failed to handle REQ/COUNT: ${error}`);
          await socketSafeSend(socket, ["NOTICE", "error: internal server error"]);
          socket.close(1011, "error: internal server error");
        }
      
        break;
      }

      // NIP-77 negentropy syncing
      case "NEG-OPEN": {
        try {
          await handleNegOpen(socket, args);
        } catch (error) {
          logger.error(`handleWebSocketMessage - Failed to handle NEG-OPEN: ${error}`);
          if (typeof args[0] === "string") await socketSafeSend(socket, ["NEG-ERR", args[0], "error: internal server error"]);
        }
        break;
      }
      case "NEG-MSG": {
        try {
          await handleNegMsg(socket, args);
        } catch (error) {
          logger.error(`handleWebSocketMessage - Failed to handle NEG-MSG: ${error}`);
          if (typeof args[0] === "string") await socketSafeSend(socket, ["NEG-ERR", args[0], "error: internal server error"]);
        }
        break;
      }
      case "NEG-CLOSE": {
        handleNegClose(socket, args);
        break;
      }

      case "CLOSE": {
        // Not queued: behind a pile of EVENTs it could run after a newer REQ with the same id.
        handleClose(socket, typeof args[0] === 'string' ? args[0] : undefined);
        break;
      }

      default: {
        logger.debug(`handleWebSocketMessage - Unknown command: ${type}`);
        await socketSafeSend(socket, ["NOTICE", "error: unknown command"]);
        break;
      }
    }
  } catch (error) {
    logger.error(`handleWebSocketMessage - Internal server error: ${error}`);
    await socketSafeSend(socket, ["NOTICE", "error: internal server error"]);
    socket.close(1011, "error: internal server error");
  }
};

// URLs this relay is reached at, for NIP-62 `relay` tags: the configured public URL, the
// relay.<host> subdomain, <host>/relay, the WebSocket path, and the host the client is on when it is one of this server.
const getRelayServiceUrls = (domain: string): string[] => {
  const hosts = new Set([String(getConfig(domain, ["server", "host"]) || ""), isOwnHost(domain) ? domain : ""].filter(host => host !== ""));
  const urls = [String(getConfig(domain, ["relay", "url"]) || "")];
  // cdn.<host> too: some clients list the media host as a relay, and nginx passes its
  // root WebSocket upgrades here.
  for (const host of hosts) urls.push(host, `relay.${host}`, `cdn.${host}`, `${host}/relay`, `${host}/api/v2/relay`);
  return urls;
};

// NIP-42 `relay` tag: the host is enough ("just checking if the domain name is correct").
const MAX_AUTH_PUBKEYS = 10;
const isAuthForRelay = (relayUrl: unknown, domain: string): boolean => {
  if (typeof relayUrl !== "string" || relayUrl.trim() === "") return false;
  const hostOf = (url: string): string => normalizeRelayUrl(url).split("/")[0].split(":")[0];
  const host = hostOf(relayUrl);
  return host !== "" && getRelayServiceUrls(domain).some(url => url !== "" && hostOf(url) === host);
};

// Whether the event a repost carries is a protected one.
const hasProtectedEvent = (content: string): boolean => {
  if (!content.includes('"-"')) return false;
  try {
    const tags = JSON.parse(content)?.tags;
    return Array.isArray(tags) && tags.some(tag => Array.isArray(tag) && tag[0] === "-");
  } catch {
    return false;
  }
};

const isStorableNumber = (value: unknown, max: number): boolean => Number.isInteger(value) && Number(value) >= 0 && Number(value) <= max;

// Handle EVENT. `announce` false: open subscriptions are not told about it.
const handleEvent = async (socket: ExtendedWebSocket, event: MetadataEvent, announce: boolean = true) => {

  // What no store can hold. Said before anything else, so a client does not try again.
  if (!isStorableNumber(event.created_at, 0xFFFFFFFF) || !isStorableNumber(event.kind, 65535)) {
    logger.debug(`handleEvent - Blocked event with an impossible kind or date: ${event.id}`);
    socketReply(socket, ["OK", event.id, false, "invalid: created_at and kind must be whole numbers in their range"]);
    return;
  }

  // Check if the event pubkey is banned. A request to vanish is taken from anyone (NIP-62).
  if (event.kind !== 62 && await isEntityBanned(event.pubkey, "registered")) {
    logger.debug(`handleEvent - Blocked banned pubkey: ${event.pubkey}`);
    socketReply(socket, ["NOTICE", "blocked: banned pubkey"]);
    socketReply(socket, ["OK", event.id, false, "blocked: banned pubkey"]);
    removeAllSubscriptions(socket, 1008);
    return;
  }

  // Check if the event is banned
  if (await isEntityBanned(event.id, "events")) {
    logger.debug(`handleEvent - Blocked banned event: ${event.id}`);
    socketReply(socket, ["NOTICE", "blocked: banned event"]);
    socketReply(socket, ["OK", event.id, false, "blocked: banned event"]);
    removeAllSubscriptions(socket, 1008);
    return;
  }

  // Rebroadcasts of an event in memory are most of the traffic: answered before the signature
  // is checked, which is the expensive part. NIP-01: a duplicate is an OK true.
  const isIsolated = getConfig(socket.reqInfo.domain, ["relay","isolated"]) === true;
  const passingKey = `${isIsolated ? socket.reqInfo.domainId : 0}:${event.id}`;
  const isDuplicate = (): boolean => {
    if (isStoreOnly()) return isInRelayStore(event.id);
    const stored = eventStore.eventIndex.get(event.id);
    return stored !== undefined && (!isIsolated || stored.tenantid === socket.reqInfo.domainId);
  };
  // One the LMDB store lacks goes on: once its signature is checked, it is written there.
  if (isDuplicate() && (!isServingFromStore() || isInRelayStore(event.id))) {
    logger.debug(`handleEvent - Duplicate event: ${event.id}`);
    socketReply(socket, ["OK", event.id, true, "duplicate: already have this event"]);
    return;
  }

  if (isEphemeral(event.kind) && isJustPassed(passingKey)) {
    logger.debug(`handleEvent - Passing event sent a moment ago: ${event.id}`);
    socketReply(socket, ["OK", event.id, true, "duplicate: already have this event"]);
    return;
  }

  // Check if the event is valid
  const validEvent = await isEventValid(event, getConfig(socket.reqInfo.domain, ["relay", "limitation", "created_at_lower_limit"]),
  getConfig(socket.reqInfo.domain, ["relay", "limitation", "created_at_upper_limit"]));

  if (validEvent.status !== "success") {
    logger.debug(`handleEvent - Invalid event: ${event.id}, ${validEvent.message}`);
    socketReply(socket, ["NOTICE", `invalid: ${validEvent.message}`]);
    socketReply(socket, ["OK", event.id, false, `invalid: ${validEvent.message}`]);
    return;
  }

  // NIP-43 join and leave requests: answered here, never stored or broadcast (the claim is secret).
  if (MEMBERSHIP_REQUEST_KINDS.has(event.kind)) {
    await handleMembershipRequest(socket, event);
    return;
  }

  // NIP-42: AUTH events go in AUTH messages and are never broadcast.
  if (event.kind === 22242) {
    socketReply(socket, ["OK", event.id, false, "invalid: kind 22242 is only accepted in AUTH messages"]);
    return;
  }

  // Restricted writes (#59): AUTH proves who is connected, not who signed the event, so a
  // member could otherwise upload anyone's events. Here the author has to be a member too.
  // Requests to vanish are the exception (NIP-62: regardless of the user's status).
  if (event.kind !== 62 && getConfig(socket.reqInfo.domain, ["relay", "limitation", "restricted_writes"]) === true && !await isRelayMember(event.pubkey)) {
    logger.debug(`handleEvent - Blocked event from a non-member author: ${event.id}`);
    socketReply(socket, ["OK", event.id, false, "restricted: the author of this event is not a member of this relay"]);
    return;
  }

  // Check if the event has more tags than allowed
  if (event.tags.length > getConfig(socket.reqInfo.domain, ["relay", "limitation", "max_event_tags"])) {
    logger.debug(`handleEvent - Blocked event with too many tags: ${event.id}`);
    socketReply(socket, ["NOTICE", "blocked: too many tags"]);
    socketReply(socket, ["OK", event.id, false, "blocked: too many tags"]);
    return;
  }

  // Check if the event content is too large
  if (event.content.length > getConfig(socket.reqInfo.domain, ["relay", "limitation", "max_content_length"])) {
    logger.debug(`handleEvent - Blocked event with too large content: ${event.id}`);
    socketReply(socket, ["NOTICE", "blocked: event content too large"]);
    socketReply(socket, ["OK", event.id, false, "blocked: event content too large"]);
    return;
  }

  // set the tenant id for the event
  event.tenantid = socket.reqInfo.domainId;

  // NIP-40 Event expiration
  const expirationTag = event.tags.find(tag => tag[0] === "expiration");
  if (expirationTag && expirationTag.length >= 2) {
    // Digits only: the rest of the relay reads it as a number, and one it can't read is an
    // event that never expires.
    const expirationTimestamp = /^\d{1,15}$/.test(expirationTag[1]) ? Number(expirationTag[1]) : NaN;
    if (isNaN(expirationTimestamp)) {
      logger.debug(`handleEvent - Blocked event with invalid expiration timestamp: ${event.id}`);
      socketReply(socket, ["NOTICE", "error: invalid expiration timestamp"]);
      socketReply(socket, ["OK", event.id, false, "invalid: expiration tag is not a timestamp"]);
      return;
    }
    if ( Math.floor(Date.now() / 1000) > expirationTimestamp) {
      logger.debug(`handleEvent - Blocked expired event: ${event.id}, expiration: ${expirationTimestamp}`);
      socketReply(socket, ["NOTICE", "error: event expired"]);
      socketReply(socket, ["OK", event.id, false, "invalid: event has expired"]);
      return;
    }
  }

  // Proof of work (NIP-13): measured on the id against the relay minimum, not against the
  // target the event declares for itself.
  const powError = checkPow(event.id, event.tags, Number(getConfig(socket.reqInfo.domain, ["relay", "limitation", "min_pow_difficulty"])) || 0);
  if (powError !== "") {
    logger.debug(`handleEvent - Blocked event without enough proof of work: ${event.id}, ${powError}`);
    socketReply(socket, ["OK", event.id, false, powError]);
    return;
  }

  // Check if the event has invalid tags that are not whitelisted (if whitelist is enabled)
  const relayTags = toConfigList(getConfig(socket.reqInfo.domain, ["relay", "tags"]));
  if (relayTags.length > 0) {
    const tags = event.tags.map(tag => tag[0]);
    const invalidTags = tags.filter(tag => !relayTags.includes(tag) && allowedTags.includes(tag) == false);
    if (invalidTags.length > 0) {
      logger.debug(`handleEvent - Blocked event with invalid tags: ${event.id}, ${invalidTags.join(", ")}`);
      socketReply(socket, ["NOTICE", `blocked: invalid tags: ${invalidTags.join(", ")}`]);
      socketReply(socket, ["OK", event.id, false, `blocked: invalid tags: ${invalidTags.join(", ")}`]);
      return;
    }
  }

  // NIP-70: protected events are only accepted from their authenticated author
  if (event.tags.some(tag => tag[0] === "-") && !isAuthedAs(socket, event.pubkey)) {
      logger.debug(`handleEvent - Blocked protected event without author authentication: ${event.id}`);
      await sendAuthChallenge(socket);
      const reason = isAuthed(socket) ? "restricted: this event may only be published by its author" : "auth-required: this event may only be published by its author";
      socketReply(socket, ["OK", event.id, false, reason]);
      return;
  }

  // NIP-70: a repost would take it out of the relays its author chose.
  if ((event.kind === 6 || event.kind === 16) && hasProtectedEvent(event.content)) {
    logger.debug(`handleEvent - Blocked repost of a protected event: ${event.id}`);
    socketReply(socket, ["OK", event.id, false, "blocked: it carries a protected event of someone else"]);
    return;
  }

  // Plugins: the owner's own checks. The first that refuses says why.
  const verdict = await askPlugins("event.before", socket.reqInfo.domain, {pubkey: event.pubkey, ip: socket.reqInfo.ip, event});
  if (!verdict.allowed) {
    logger.debug(`handleEvent - Blocked event by a plugin: ${event.id}, ${verdict.reason}`);
    const reason = `${verdict.failed ? "error" : "blocked"}: ${verdict.reason}`;
    socketReply(socket, ["NOTICE", reason]);
    socketReply(socket, ["OK", event.id, false, reason]);
    return;
  }

  // Check if the event is duplicated. In isolated mode the check is scoped to
  // the current tenant; otherwise any matching id is a duplicate.
  const existing = eventStore.eventIndex.get(event.id);
  // An event the LMDB store never got (the import left it out) is written when it comes again.
  const fillStore = (): void => {
    if (isServingFromStore() && !isInRelayStore(event.id)) shadowPutEvents([event], isIsolated ? event.tenantid : 0, true);
  };
  if (isDuplicate()) {
    logger.debug(`handleEvent - Duplicate event in tenant ${event.tenantid}: ${event.id}`);
    fillStore();
    socketReply(socket, ["OK", event.id, true, "duplicate: already have this event"]);
    return;
  }

  // Events older than the memory horizon live only in the DB, and so do those not loaded yet
  // after a restart. An inactive one was replaced or removed: it doesn't come back.
  const isArchived = eventStore.memoryHorizon > 0 && event.created_at < eventStore.memoryHorizon && !isEphemeral(event.kind);
  const state = existing || isEphemeral(event.kind) ? null : eventStore.pendingArchive.has(event.id) ? "active" : await getEventStateDB(event.id);
  if (state === "inactive" && (isArchived || !isIsolated)) {
    logger.debug(`handleEvent - Blocked event replaced or removed before: ${event.id}`);
    const superseded = isReplaceable(event.kind) || isAddressable(event.kind);
    socketReply(socket, ["OK", event.id, false, superseded ? "duplicate: a newer version of this event is already stored" : "blocked: this event was removed from the relay"]);
    return;
  }
  if (state === "active" && !isStoreOnly() && (isArchived || !isIsolated)) {
    logger.debug(`handleEvent - Duplicate archived event: ${event.id}`);
    fillStore();
    socketReply(socket, ["OK", event.id, true, "duplicate: already have this event"]);
    return;
  }

  // NIP-04 DMs per author and day: bots used them as a message bus (14k a day from one key).
  if (event.kind == 4) {
    const maxPerDay = Number(getConfig(socket.reqInfo.domain, ["relay", "dmMaxPerDay"]) ?? 1000);
    if (maxPerDay > 0) {
      const day = Math.floor(Date.now() / 86400000);
      const sent = await redisCore.incrementWithExpire(`relay:dm:${event.pubkey}:${day}`, 90000);
      if (sent != null && sent > maxPerDay) {
        logger.debug(`handleEvent - Daily DM limit reached for ${event.pubkey}: ${event.id}`);
        socketReply(socket, ["OK", event.id, false, "rate-limited: too many direct messages today"]);
        return;
      }
    }
  }

  // Ephemeral events
  if (isEphemeral(event.kind)) {
    // Its copy can have come in while this one was being checked.
    if (isJustPassed(passingKey)) {
      socketReply(socket, ["OK", event.id, true, "duplicate: already have this event"]);
      return;
    }
    rememberPassed(passingKey);
    keepAnswer(passingKey, event);
    tellSubscribers(event, isIsolated ? event.tenantid : undefined);
    socketReply(socket, ["OK", event.id, true, "ephemeral: accepted but not stored"]);
    return;
  }

  // NIP-62: events of a pubkey that asked to vanish, up to its request, must not come back,
  // nor the gift wraps that were addressed to it. On its own, the LMDB store looks at this and
  // at the deletions when it takes the event.
  const vanishSubjects = isStoreOnly() ? [] : event.kind === 1059 ? getGiftWrapRecipients(event) : [event.pubkey];
  for (const subject of vanishSubjects) {
    if (event.created_at > await getVanishedUntil(subject, isIsolated ? event.tenantid : undefined)) continue;
    logger.debug(`handleEvent - Blocked event older than a request to vanish of ${subject}: ${event.id}`);
    socketReply(socket, ["OK", event.id, false, "blocked: this pubkey asked to vanish, events up to that request are not accepted"]);
    return;
  }

  // NIP-09: an event its author already deleted is not taken back.
  if (event.kind !== 5 && event.kind !== 62 && !isStoreOnly() && await isEventDeletedDB(event, isIsolated ? event.tenantid : undefined)) {
    logger.debug(`handleEvent - Blocked event deleted by its author: ${event.id}`);
    socketReply(socket, ["OK", event.id, false, "blocked: this event was deleted by its author"]);
    return;
  }

  // Too many events waiting to be stored: refused before it replaces
  // or deletes anything.
  // Pending lives in RAM until the next flush: past the cap the DB is not keeping up, and
  // taking more only widens what a restart would lose.
  if (isArchived && eventStore.pendingArchive.size >= MAX_PENDING_ARCHIVE) {
    logger.debug(`handleEvent - Too many old events waiting to be stored: ${event.id}`);
    socketReply(socket, ["OK", event.id, false, "rate-limited: too many old events, try again later"]);
    return;
  }
  if (!isArchived && eventStore.pending.size >= MAX_PENDING) {
    logger.warn(`handleEvent - Too many events waiting to be stored (${eventStore.pending.size}): ${event.id}`);
    socketReply(socket, ["OK", event.id, false, "rate-limited: relay is busy, try again later"]);
    return;
  }

  // Replaceable and addressable events. Addressables (30000-39999) are keyed by their d tag
  // too; they used to be stored side by side, so every version stayed active.
  // The version this event replaces: it stays until this one is accepted.
  let replaced: { event: MetadataEvent, isPending: boolean } | null = null;
  const dTag = isAddressable(event.kind) ? getDTag(event.tags) : "";
  // An isolated tenant keeps its own version: here it neither counts nor goes away.
  const isolatedTenants = isIsolated ? [] : getIsolatedTenants();
  if (isReplaceable(event.kind) || isAddressable(event.kind)) {
    // Newest stored version in memory. Outside isolated mode any tenant's version counts;
    // the old condition only matched in isolated mode, so nothing was ever replaced.
    let oldEventEntry: [string, EventIndex] | null = null;
    for (const id of getReplaceableIds(event.pubkey, event.kind, dTag)) {
      const entry = eventStore.eventIndex.get(id);
      if (!entry) continue;
      if (isIsolated ? entry.tenantid !== event.tenantid : isolatedTenants.includes(Number(entry.tenantid))) continue;
      if (!oldEventEntry || entry.created_at > oldEventEntry[1].created_at) oldEventEntry = [id, entry];
    }

    // Not in memory: an older-than-horizon version may still be the current one in the DB.
    // Addressables skip this: matching their d tag in the DB costs a scan per event, and
    // archived duplicates are collapsed when served anyway.
    if (!oldEventEntry && eventStore.memoryHorizon > 0 && isReplaceable(event.kind)) {
      const newestStored = await getNewestReplaceableDB(event.pubkey, event.kind, isIsolated ? event.tenantid : undefined, isolatedTenants);
      if (newestStored !== null && newestStored >= event.created_at) {
        logger.debug(`handleEvent - Rejected replaceable event older than the stored one: ${event.id}`);
        socketReply(socket, ["OK", event.id, false, "rejected: replaceable event is older or equal to existing event"]);
        return;
      }
    }

    if (oldEventEntry) {
      // A version not flushed yet is only in pending (getEventById reads the chunks). It
      // used to be dropped without comparing, so an older copy replayed within the minute
      // replaced the newest one, and the newest never reached the DB.
      const pendingOld = eventStore.pending.get(oldEventEntry[0]);
      const oldEvent = pendingOld ?? await getEventById(oldEventEntry[0], eventStore);

      if (!oldEvent && !oldEventEntry[1].processed) {
        eventStore.eventIndex.delete(oldEventEntry[0]);
      }
      else if (oldEvent) {
        if (event.created_at > oldEvent.created_at ||
            (event.created_at === oldEvent.created_at && event.id < oldEvent.id)) {
          replaced = { event: oldEvent, isPending: pendingOld !== undefined };
        } else {
          logger.debug(`handleEvent - Rejected replaceable event: ${event.id}`);
          socketReply(socket, ["OK", event.id, false, "duplicate: a newer version of this event is already stored"]);
          return;
        }
      }
    }
  }

  // Event kind 1040 (NIP-03)
  if (event.kind === 1040) {
    const validEtag = event.tags.some(tag => tag[0] === "e" &&  typeof tag[1] === "string" &&  /^[a-f0-9]{64}$/i.test(tag[1]));
    const validKtag = event.tags.some(tag => tag[0] === "k" &&  typeof tag[1] === "string" &&  /^\d+$/.test(tag[1]) && Number(tag[1]) >= 0 && Number(tag[1]) <= 65535);

    if (!validEtag || !validKtag) {
      logger.debug(`handleEvent - Rejected kind:1040 event ${event.id} due to missing required tags.`);
      socketReply(socket, ["NOTICE", "invalid: missing required OpenTimestamps tags"]);
      socketReply(socket, ["OK", event.id, false, "invalid: missing required OpenTimestamps tags (e,k)"]);
      return;
    }

    if(!isBase64(event.content)) {
      logger.debug(`handleEvent - Rejected kind:1040 event ${event.id} due to invalid encoding.`);
      socketReply(socket, ["NOTICE", "invalid: OpenTimestamps proof must be Base64 encoded"]);
      socketReply(socket, ["OK", event.id, false, "invalid: OpenTimestamps proof must be Base64 encoded"]);
      return;
    }
  }

  let returnMessage = "";
  let deletedIds: string[] = [];
  let vanishedInDB: Promise<number> | undefined;

  // Event kind 5 (NIP-09) Event deletion
  if (event.kind === 5) {

    if (!getDeletionTargets(event).hasTargets) {
      logger.debug(`handleEvent - Rejected kind:5 event ${event.id} due to missing required tags.`);
      socketReply(socket, ["NOTICE", "invalid: missing required tags"]);
      socketReply(socket, ["OK", event.id, false, "invalid: missing required tags"]);
      return;
    }
  }
  if (event.kind === 5 && !isStoreOnly()) {

    const targets = getDeletionTargets(event);
    const inMemory: Map<string, MetadataEvent | null> = new Map();
    for (const id of targets.ids) {
      if (eventStore.eventIndex.has(id)) inMemory.set(id, await getEventById(id, eventStore));
    }

    // Events past the memory horizon are looked up in the DB, and so are the indexed ones
    // memory couldn't read: a stale position made those deletions get lost silently.
    const lookInDB = targets.ids.filter(id => !eventStore.pending.has(id) && !eventStore.pendingArchive.has(id) && !inMemory.get(id));
    const archivedToDelete = lookInDB.length > 0
      ? await getEventsByIdDB(lookInDB, isIsolated ? event.tenantid : undefined)
      : [];

    const candidates: (MetadataEvent | null | undefined)[] = targets.ids.map(id =>
      eventStore.pending.get(id) ??
      eventStore.pendingArchive.get(id) ??
      inMemory.get(id) ??
      archivedToDelete.find(e => e.id === id)
    );

    // `a` tags: every version of that address up to the deletion's created_at.
    let deletedInDB = 0;
    for (const address of targets.addresses) {
      for (const id of getReplaceableIds(address.pubkey, address.kind, address.d)) {
        const entry = eventStore.eventIndex.get(id);
        if (!entry || entry.created_at > event.created_at) continue;
        candidates.push(eventStore.pending.get(id) ?? await getEventById(id, eventStore));
      }
      const addressValue = `${address.kind}:${address.pubkey}:${address.d}`;
      for (const archived of eventStore.pendingArchive.values()) {
        if (archived.created_at <= event.created_at && getEventAddress(archived) === addressValue) candidates.push(archived);
      }
      // Older and superseded versions are only in the DB.
      deletedInDB += await deleteAddressDB(address, event.created_at, isIsolated ? event.tenantid : undefined);
    }

    // Deleting a deletion or a request to vanish has no effect (NIP-09, NIP-62). Gift wraps
    // are signed by throwaway keys, so their recipient may delete them (NIP-59).
    const isOwnGiftWrap = (e: MetadataEvent) => e.kind === 1059 && e.tags.some(tag => tag[0] === "p" && tag[1] === event.pubkey);
    const eventsToDelete = candidates.filter((e): e is MetadataEvent =>
      !!e && e.kind !== 5 && e.kind !== 62 && (e.pubkey === event.pubkey || isOwnGiftWrap(e)) && (!isIsolated || e.tenantid === event.tenantid)
    );

    // Stored even when nothing was found: clients send deletions to every relay, and it
    // keeps the events from being published here later.
    if (eventsToDelete.length > 0 || deletedInDB > 0) returnMessage = "deleted: events successfully deleted (kind 5)";

    // Add events to pendingDelete
    eventsToDelete.forEach(e => {
      eventStore.pendingDelete.set(e.id, e);
    });
    deletedIds = eventsToDelete.map(e => e.id);

    rememberDeletion(event);

  }

  // Event kind 62 (NIP-62) Request to Vanish
  if (event.kind === 62) {

    const relayTags = event.tags.filter(tag => tag[0] === "relay");
    if (relayTags.length === 0) {
      logger.debug(`handleEvent - Rejected kind:62 event ${event.id} due to missing required tags.`);
      socketReply(socket, ["NOTICE", "invalid: missing required tags"]);
      socketReply(socket, ["OK", event.id, false, "invalid: missing required tags"]);
      return;
    }

    if (!isVanishForRelay(event.tags, getRelayServiceUrls(socket.reqInfo.domain))) {
      logger.debug(`handleEvent - Rejected kind:62 event ${event.id} due to invalid relay tag.`);
      socketReply(socket, ["NOTICE", "invalid: invalid relay tag"]);
      socketReply(socket, ["OK", event.id, false, "invalid: invalid relay tag"]);
      return;
    }
  }
  if (event.kind === 62 && !isStoreOnly()) {

    // What goes: the pubkey's own events up to the request, its NIP-09 deletions included,
    // and the gift wraps addressed to it. Other people's events that mention it stay, and so
    // do its requests to vanish.
    const sameTenant = (e: { tenantid?: number }) => !isIsolated || e.tenantid === event.tenantid;
    const vanishes = (e: MetadataEvent): boolean =>
      e.created_at <= event.created_at && e.kind !== 62 && sameTenant(e) &&
      (e.pubkey === event.pubkey || (e.kind === 1059 && e.tags.some(tag => tag[0] === "p" && tag[1] === event.pubkey)));

    // A request this process already carried out up to a later created_at left nothing to
    // remove: skip the scan, or anyone could stall the loop resending vanishes.
    const vanishTenant = isIsolated ? event.tenantid : undefined;
    const alreadyVanished = getLocalVanish(event.pubkey, vanishTenant) >= event.created_at;

    // Gift wraps addressed to the pubkey come from the tag index; only if the DB can't
    // answer is every gift wrap in memory decoded to read its p tag.
    const giftWraps = alreadyVanished ? new Set<string>() : await getGiftWrapIdsDB(event.pubkey, event.created_at, vanishTenant);
    const storedEvents = alreadyVanished ? [] : await getEventsByTimerange(
      0,
      event.created_at,
      eventStore,
      entry => (entry.pubkey === event.pubkey || (entry.kind === 1059 && (giftWraps === null || giftWraps.has(entry.id)))) && sameTenant(entry)
    );

    const eventsToDelete: MetadataEvent[] = [...eventStore.pending.values(), ...storedEvents].filter(vanishes);

    for (const [id, e] of eventStore.pendingArchive) {
      if (vanishes(e)) eventStore.pendingArchive.delete(id);
    }

    // Older events and inactive rows (superseded, expired) are not in memory; remove them
    // straight from the DB. Runs in the background and in batches: a big account would
    // otherwise hold an event queue slot.
    vanishedInDB = vanishPubkeyDB(event.pubkey, event.created_at, isIsolated ? event.tenantid : undefined).catch(() => -1);

    returnMessage = "deleted: events successfully deleted (kind 62)";

    // Add events to pendingDelete
    eventsToDelete.forEach(e => {
      eventStore.pendingDelete.set(e.id, e);
    });

    // From here on nothing up to the request is taken back.
    rememberVanish(event.pubkey, event.created_at, isIsolated ? event.tenantid : undefined);

  }

  // NIP-22 comments need a root scope (K plus E, A or I); the root can be an article, a URL
  // or a file, not only a NIP-7D thread. Kind 11 has no required tags: its title is a SHOULD.
  if (event.kind === 1111 && !hasCommentRootScope(event.tags)) {
    logger.debug(`handleEvent - Rejected kind:1111 event ${event.id} due to missing root scope tags.`);
    socketReply(socket, ["NOTICE", "invalid: missing root scope tags (K and E, A or I)"]);
    socketReply(socket, ["OK", event.id, false, "invalid: missing root scope tags (K and E, A or I)"]);
    return;
  }

  // NIP-B0 (Bookmarks)
  if (event.kind === 39701) {
    const d = event.tags.find(t => t[0] === "d")?.[1] ?? "";
    const hasD = typeof d === "string" && d.trim().length > 0;
    // Only https:// is left out: an http address keeps its scheme.
    const hasScheme = /^https:\/\//i.test(d);
    if (!hasD || hasScheme) {
      logger.debug(`Rejected kind:39701 ${event.id} (missing d or d has scheme)`);
      socketReply(socket, ["NOTICE", "invalid: d tag required without scheme"]);
      socketReply(socket, ["OK", event.id, false, "invalid: d tag required without scheme"]);
      return;
    }
  }

  // NIP-A0 (Voice Messages)
  if (event.kind === 1222 || event.kind === 1244) {
    const isHttpUrl = typeof event.content === "string" && /^(https?:)\/\/\S+$/i.test(event.content);
    if (!isHttpUrl) {
      socketReply(socket, ["NOTICE", "invalid: content must be a direct http(s) URL"]);
      socketReply(socket, ["OK", event.id, false, "invalid: content must be a direct http(s) URL"]);
      return;
    }

    if (event.kind === 1244) {
      const hasParentRef = event.tags.some(t =>
        (t[0] === "E" || t[0] === "e" || t[0] === "a") &&
        typeof t[1] === "string" && t[1].trim().length > 0
      );
      if (!hasParentRef) {
        socketReply(socket, ["NOTICE", "invalid: reply must reference a parent (E/e or a)"]);
        socketReply(socket, ["OK", event.id, false, "invalid: missing parent reference"]);
        return;
      }
    }
  }

  // Notify all clients about the new event, once it is accepted.
  const liveEvent = { ...event };
  const broadcast = (): void => {
    if (announce) tellSubscribers(liveEvent, isIsolated ? liveEvent.tenantid : undefined);
  };

  event = await fillEventMetadata(event);

  if (isStoreOnly()) {
    const tenantid = isIsolated ? event.tenantid : undefined;
    const result = await acceptEvent(event, tenantid ?? 0);
    if (result.status == "error") {
      socketReply(socket, ["OK", event.id, false, "error: could not store the event, try again later"]);
      return;
    }
    if (!result.stored) {
      logger.debug(`handleEvent - Event ${event.id} not taken by the LMDB store: ${result.message}`);
      socketReply(socket, result.message == "duplicate" ? ["OK", event.id, true, "duplicate: already have this event"] : ["OK", event.id, false, STORE_REFUSALS[result.message] ?? `blocked: ${result.message}`]);
      return;
    }
    // Removed a moment ago and sent again: accepted, so shown.
    unhideRelayEvents([event.id], true);
    if (event.kind === 5) {
      if (result.deleted > 0) returnMessage = "deleted: events successfully deleted (kind 5)";
      forgetDeletedRows(event, tenantid);
    }
    if (event.kind === 62) {
      returnMessage = "deleted: events successfully deleted (kind 62)";
      // Already carried out up to a later date: nothing is left to look for.
      if (getLocalVanish(event.pubkey, tenantid) < event.created_at) {
        rememberVanish(event.pubkey, event.created_at, tenantid);
        shadowVanishPubkey(event.pubkey, event.created_at, tenantid ?? 0, vanishPubkeyDB(event.pubkey, event.created_at, tenantid).catch(() => -1));
      }
    }
    broadcast();
    socketReply(socket, ["OK", event.id, true, returnMessage]);
    tellPlugins("event.after", socket.reqInfo.domain, {pubkey: event.pubkey, ip: socket.reqInfo.ip, event});
    return;
  }

  // The LMDB store takes it as it is, before the content is compressed for the chunks. When
  // it is the one serving, the OK waits until the event is in it.
  const servedFromStore = isServingFromStore();
  if (replaced && !replaced.isPending && !servedFromStore && !await dbUpdate("events", {"active": "0"}, ["event_id"], [replaced.event.id])) {
    logger.debug(`handleEvent - Failed to delete replaceable event: ${replaced.event.id}`);
    socketReply(socket, ["NOTICE", "error: failed to delete replaceable event"]);
    socketReply(socket, ["OK", event.id, false, "error: failed to delete replaceable event"]);
    return;
  }
  let refused = "";
  const written = shadowPutEvents([event], isIsolated ? event.tenantid : 0, false, (_event, reason) => { refused = reason; });
  if (servedFromStore && !await written) {
    socketReply(socket, ["OK", event.id, false, "error: could not store the event, try again later"]);
    return;
  }
  // The store knew better than memory and the DB: the client is told what happened.
  if (servedFromStore && refused !== "") {
    logger.debug(`handleEvent - Event ${event.id} refused by the LMDB store: ${refused}`);
    socketReply(socket, ["OK", event.id, false, STORE_REFUSALS[refused] ?? `blocked: ${refused}`]);
    return;
  }
  // Removed a moment ago (an admin, an older version) and sent again: accepted, so shown.
  unhideRelayEvents([event.id], true);

  // The store removes the author's own targets by itself; gift wraps deleted by their
  // recipient and events of other tenants go here. No wait for the flush.
  if (deletedIds.length > 0) shadowDeleteEvents(deletedIds);
  if (event.kind === 62) shadowVanishPubkey(event.pubkey, event.created_at, isIsolated ? event.tenantid : 0, vanishedInDB);

  // Accepted: only now the version it replaces goes.
  if (replaced) {
    const old = replaced.event;
    // The store already replaced it; if this fails, pendingDelete removes the row later.
    if (servedFromStore && !replaced.isPending) await dbUpdate("events", {"active": "0"}, ["event_id"], [old.id]);
    // A flush may be writing it right now: pendingDelete removes it afterwards.
    eventStore.pending.delete(old.id);
    eventStore.pendingDelete.set(old.id, old);
    eventStore.eventIndex.delete(old.id);
  }
  // Replaced versions past the memory horizon are only in the DB.
  if (isReplaceable(event.kind) && eventStore.memoryHorizon > 0) {
    await deactivateSupersededDB(event, isIsolated ? event.tenantid : undefined, isolatedTenants);
  }

  // Old events stay out of memory; persistArchivedEvents writes them to the DB in batches.
  if (isArchived) {
    eventStore.pendingArchive.set(event.id, event);
    broadcast();
    socketReply(socket, ["OK", event.id, true, returnMessage]);
    tellPlugins("event.after", socket.reqInfo.domain, {pubkey: event.pubkey, ip: socket.reqInfo.ip, event});
    return;
  }

  // Save the event to memory
  const received = event;
  event = await compressEvent(event);
  const expiration = expirationTag ? Number(expirationTag[1]) : undefined;
  eventStore.eventIndex.set(event.id, {
    id: event.id,
    chunkIndex: -1, 
    position: -1, 
    processed: false,
    created_at: event.created_at,
    kind: event.kind,
    pubkey: event.pubkey,
    expiration: expiration,
    tenantid: socket.reqInfo.domainId,
  });
  eventStore.pending.set(event.id, event);
  indexReplaceable(event.id, event.pubkey, event.kind, dTag);
  eventStore.globalIds.add(event.id);
  if (event.pubkey) {
    eventStore.globalPubkeys.add(event.pubkey);
  }

  if (expiration !== undefined) {
    eventStore.globalExpirable.add(event.id);
  }

  broadcast();

  // Send confirmation to the client
  socketReply(socket, ["OK", event.id, true, returnMessage]);
  tellPlugins("event.after", socket.reqInfo.domain, {pubkey: received.pubkey, ip: socket.reqInfo.ip, event: received});

  return;
  
};

/**
 * Takes an event its author brings over HTTP (importing their history): the same path as an
 * EVENT message, on a connection where they are the authenticated key (NIP-42). Subscribers
 * are not told: thousands of old notes in a row would flood whoever has the feed open.
 * @returns The OK the relay answers with.
 */
const takeOwnEvent = async (event: Event, reqInfo: IpInfo): Promise<{ accepted: boolean, message: string }> => {
  let answer: { accepted: boolean, message: string } | null = null;
  const socket = {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    reqInfo,
    send: (data: string, sent?: () => void) => {
      const [type, id, accepted, message] = JSON.parse(data);
      if (type === "OK" && id === event.id) answer = { accepted, message: String(message || "") };
      sent?.();
    },
    close: () => {},
    terminate: () => {},
  } as unknown as ExtendedWebSocket;
  authSessions.set(socket, new Set([event.pubkey]));
  await enqueueRelayTask({ fn: handleEvent, args: [socket, event, false] });
  return answer ?? { accepted: false, message: "error: could not process the event, try again later" };
};

const handleMembershipRequest = async (socket: ExtendedWebSocket, event: Event): Promise<void> => {
  const reply = (accepted: boolean, message: string) => socketReply(socket, ["OK", event.id, accepted, message]);

  if (Math.abs(Math.floor(Date.now() / 1000) - event.created_at) > MEMBERSHIP_REQUEST_WINDOW) {
    reply(false, "invalid: created_at must be within a few minutes of now");
    return;
  }
  if (getConfig(socket.reqInfo.domain, ["relay", "limitation", "auth_required"]) !== true) {
    reply(false, "unsupported: this relay is open to everyone, there is no membership");
    return;
  }

  try {
    const member = await isRelayMember(event.pubkey);

    if (event.kind === 28936) {
      if (!member) {
        reply(true, "duplicate: you are not a member of this relay.");
        return;
      }
      if (!await setRelayMember(event.pubkey, false, "nip43 leave")) {
        reply(false, "error: could not update the membership");
        return;
      }
      authSessions.get(socket)?.delete(event.pubkey);
      logger.info(`handleMembershipRequest - ${event.pubkey} left the relay | IP:`, socket.reqInfo.ip);
      reply(true, "info: you are no longer a member of this relay.");
      return;
    }

    if (member) {
      reply(true, "duplicate: you are already a member of this relay.");
      return;
    }

    // Registered users are members by default; one who left comes back without a code.
    const joined = await hasAccount(event.pubkey)
      ? await setRelayMember(event.pubkey, true, "nip43 rejoin")
      : await redeemClaim(String(event.tags.find(tag => tag[0] === "claim")?.[1] ?? "").trim(), event.pubkey);
    if (!joined) {
      logger.debug(`handleMembershipRequest - Invalid claim from ${event.pubkey} | IP:`, socket.reqInfo.ip);
      reply(false, "restricted: that is an invalid invite code.");
      return;
    }
    logger.info(`handleMembershipRequest - ${event.pubkey} joined the relay | IP:`, socket.reqInfo.ip);
    reply(true, "info: welcome to the relay!");
  } catch (error) {
    logger.error(`handleMembershipRequest - Error handling kind ${event.kind} from ${event.pubkey}: ${error}`);
    reply(false, "error: could not process the request");
  }
};

// Old events accepted but not yet written to the DB (flushed every minute).
const MAX_PENDING_ARCHIVE = 20000;
const MAX_PENDING = 100000;

// Time a REQ may spend waiting for and reading archived events.
const ARCHIVE_REQ_BUDGET_MS = 4000;

// Same default as workers/getEvents.ts when a filter has no since.
const DEFAULT_SINCE_SECONDS = 86400 * 90;


const isExpiredEvent = (event: Event, now: number): boolean => {
  const tag = event.tags.find(t => t[0] === "expiration");
  if (!tag || tag.length < 2) return false;
  const expiration = Number(tag[1]);
  return Number.isFinite(expiration) && expiration < now;
};

// Keeps only the newest version of each replaceable / addressable event.
const collapseReplaceable = (events: Event[]): Event[] => {
  const keyOf = (e: Event): string | null => {
    if (isReplaceable(e.kind)) return `${e.pubkey}:${e.kind}`;
    if (isAddressable(e.kind)) return `${e.pubkey}:${e.kind}:${e.tags.find(t => t[0] === "d")?.[1] ?? ""}`;
    return null;
  };
  const newest = new Map<string, Event>();
  for (const e of events) {
    const key = keyOf(e);
    if (!key) continue;
    const current = newest.get(key);
    if (!current || e.created_at > current.created_at || (e.created_at === current.created_at && e.id < current.id)) {
      newest.set(key, e);
    }
  }
  return events.filter(e => {
    const key = keyOf(e);
    return !key || newest.get(key) === e;
  });
};

/**
 * Completes the in-memory results with events older than the memory horizon, read from the DB.
 * The worker scans memory from max(since, now - 90 days); everything older than that and
 * the horizon comes from the DB, as long as the filter is selective and still wants events.
 * Keeps track of whether anything was left out, for the NIP-67 hint.
 */
const addArchivedEvents = async (filters: Filter[], memory: StoredEventsResult, maxLimit: number, tenantid: number | undefined, client: string): Promise<StoredEventsResult> => {

  const memoryEvents = memory.events;
  let { more, complete } = memory;

  const horizon = eventStore.memoryHorizon;
  if (!horizon) {
    // Everything is in memory, but a filter without since is only scanned 90 days back.
    return { events: memoryEvents, more, complete: complete && filters.every(f => f.since !== undefined) };
  }

  const now = Math.floor(Date.now() / 1000);
  const seen = new Set(memoryEvents.map(e => e.id));
  const archived: Event[] = [];
  // One budget for the whole REQ: up to max_filters filters would otherwise add up.
  const deadline = Date.now() + ARCHIVE_REQ_BUDGET_MS;

  for (const filter of filters) {
    const scannedFrom = filter.since !== undefined ? filter.since : now - DEFAULT_SINCE_SECONDS;
    const createdBefore = Math.max(scannedFrom, horizon);
    if (filter.since !== undefined && filter.since >= createdBefore) continue;

    const filterLimit = Math.min(filter.limit !== undefined ? filter.limit : maxLimit, maxLimit);
    let wanted = filterLimit - memoryEvents.filter(e => matchFilter(filter, e)).length;
    const idsLeft = filter.ids && filter.ids.length > 0 ? filter.ids.filter(id => !seen.has(id)).length : -1;
    if (idsLeft >= 0) wanted = Math.min(wanted, idsLeft);
    if (wanted <= 0) {
      // Limit reached with what memory had: the DB may hold more. Not so when every id was found.
      if (idsLeft !== 0) complete = false;
      continue;
    }

    const waitMs = deadline - Date.now();
    if (waitMs <= 0) {
      logger.debug(`addArchivedEvents - REQ time budget spent, skipping the remaining filters | ${client}`);
      complete = false;
      break;
    }
    if (!isArchiveFilterExact(filter)) complete = false;
    // One more than wanted, to know whether the DB holds more.
    const rows = await getArchivedEventsDB(filter, createdBefore, wanted + 1, tenantid, client, waitMs);
    if (rows === null) {
      complete = false;
      continue;
    }
    let taken = 0;
    for (const row of rows) {
      if (seen.has(row.id) || isExpiredEvent(row, now)) continue;
      if (taken >= wanted) {
        more = true;
        break;
      }
      taken++;
      seen.add(row.id);
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { metadata, tenantid: _tenantid, ...event } = row;
      archived.push(event);
    }
    if (rows.length >= Math.min(wanted + 1, ARCHIVE_MAX_LIMIT) && taken <= wanted) complete = false;
  }

  if (archived.length === 0) return { events: memoryEvents, more, complete: complete && !more };
  const events = collapseReplaceable([...memoryEvents, ...archived]);
  if (events.length > maxLimit) more = true;
  return { events: events.slice(0, maxLimit), more, complete: complete && !more };
};

// Accepted events wait in `pending` until the next flush (every minute, or until the store has
// loaded after a restart), and the workers don't scan it. Selective filters look there too, so
// a client can read what was just published.
const PENDING_SCAN_MAX = 20000;
const addPendingEvents = (filters: Filter[], stored: StoredEventsResult, maxLimit: number, tenantid: number | undefined): StoredEventsResult => {
  const events = stored.events;
  const pending = eventStore.pending;
  if (!pending || pending.size === 0) return stored;

  let { more, complete } = stored;
  const now = Math.floor(Date.now() / 1000);
  const seen = new Set(events.map(e => e.id));
  const extra: Event[] = [];
  const take = (e: MetadataEvent | undefined, filter: Filter) => {
    if (!e || seen.has(e.id) || !matchFilter(filter, e) || isExpiredEvent(e, now)) return;
    if (tenantid !== undefined && e.tenantid !== tenantid) return;
    seen.add(e.id);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { metadata, tenantid: _tenantid, ...event } = expandEvent(e);
    // Pending keeps the content compressed, like the chunks.
    extra.push(event);
  };

  for (const filter of filters) {
    // matchFilter knows nothing of NIP-50: a search would get every pending event.
    if (filter.search) {
      complete = false;
      continue;
    }
    if (filter.ids && filter.ids.length > 0) {
      for (const id of filter.ids) take(pending.get(id), filter);
      continue;
    }
    const selective = (filter.authors && filter.authors.length > 0) || Object.keys(filter).some(k => k.startsWith("#"));
    if (!selective || pending.size > PENDING_SCAN_MAX) {
      // Not scanned: what was published in the last minute may be missing.
      complete = false;
      continue;
    }
    for (const e of pending.values()) take(e, filter);
  }

  if (extra.length === 0) return { events, more, complete: complete && !more };
  const merged = collapseReplaceable([...extra, ...events].sort((a, b) => b.created_at - a.created_at));
  // Memory already gave each filter its limit, so a pending event on top went over it
  // (limit 20 answered 21). Every filter keeps its newest `limit`.
  const kept = new Set<string>();
  for (const filter of filters) {
    const filterLimit = Math.min(filter.limit !== undefined ? filter.limit : maxLimit, maxLimit);
    let taken = 0;
    for (const e of merged) {
      if (!matchFilter(filter, e)) continue;
      if (taken >= filterLimit) {
        more = true;
        break;
      }
      taken++;
      kept.add(e.id);
    }
  }
  const limited = merged.filter(e => kept.has(e.id));
  if (limited.length > maxLimit) more = true;
  return { events: limited.slice(0, maxLimit), more, complete: complete && !more };
};

// Handle REQ or COUNT
// Filters that name their events by id, or ask for replaceable kinds of given authors
// (profiles, follow lists, relay lists), are answered from eventStore.eventIndex and
// replaceableIndex: a map lookup and one decode per candidate. The worker scan reads every
// chunk header for 90 days of day segments to find the same events, about half a second
// per REQ in production, several seconds for author filters.
const ID_INDEX_MAX = 500;

/**
 * Candidate ids of a filter from the in-memory indexes, or null when no index covers it.
 */
const getIndexedCandidates = (filter: Filter): string[] | null => {
  if (filter.search) return null;
  if (Array.isArray(filter.ids) && filter.ids.length > 0) return filter.ids.length <= ID_INDEX_MAX ? [...new Set(filter.ids)] : null;
  if (!Array.isArray(filter.authors) || filter.authors.length == 0) return null;
  if (!Array.isArray(filter.kinds) || filter.kinds.length == 0 || !filter.kinds.every(kind => isReplaceable(kind))) return null;
  if (filter.authors.length * filter.kinds.length > ID_INDEX_MAX) return null;
  const ids = new Set<string>();
  for (const author of filter.authors) {
    for (const kind of filter.kinds) {
      for (const id of getReplaceableIds(author, kind)) ids.add(id);
    }
  }
  return [...ids];
};

/**
 * Reads filters by ids, or by authors and replaceable kinds, from the in-memory indexes,
 * without the worker scan.
 * @param filters - Client filters.
 * @param maxLimit - Max events to return.
 * @param tenantId - Only events of this tenant (isolated relays), or undefined.
 * @returns The stored result, or null when an index doesn't cover every filter, so the
 *          caller goes on with getEvents.
 */
const getEventsByIdIndex = async (filters: Filter[], maxLimit: number, tenantId?: number): Promise<StoredEventsResult | null> => {
  if (filters.length == 0) return null;
  const candidates = filters.map(getIndexedCandidates);
  if (candidates.some(ids => ids === null)) return null;

  try {
    const found = new Map<string, Event>();
    let more = false;
    for (const [index, filter] of filters.entries()) {
      const matched: MetadataEvent[] = [];
      for (const id of candidates[index] as string[]) {
        // Not flushed yet: addPendingEvents answers it. Falling back to the worker scan
        // here made reading back a just-published event the slowest REQ there is.
        if (eventStore.pending.has(id)) continue;
        const event = await getEventById(id, eventStore);
        // Indexed but not where the index says: let the worker scan find it.
        if (!event && eventStore.eventIndex.has(id)) return null;
        if (!event || !matchFilter(filter, event)) continue;
        if (tenantId && event.tenantid !== tenantId) continue;
        matched.push(event);
      }
      matched.sort((a, b) => b.created_at - a.created_at);
      const filterLimit = Math.min(filter.limit ? filter.limit : maxLimit, maxLimit);
      if (matched.length > filterLimit) more = true;
      for (const event of matched.slice(0, filterLimit)) {
        const { metadata, tenantid, ...plain } = event;
        found.set(plain.id, plain as Event);
      }
    }
    const events = [...found.values()];
    if (events.length > maxLimit) more = true;
    return { events: events.slice(0, maxLimit), more, complete: !more };
  } catch (error) {
    logger.warn(`getEventsByIdIndex - Falling back to the worker scan: ${error}`);
    return null;
  }
};

// Live events go to many subscriptions: the event is serialized once, and only with the
// fields of NIP-01 (the tenant id is ours).
const liveEventJson: WeakMap<object, string> = new WeakMap();
const getLiveEventJson = (event: MetadataEvent): string => {
  let json = liveEventJson.get(event);
  if (json === undefined) {
    const { id, pubkey, created_at, kind, tags, content, sig } = event;
    json = JSON.stringify({ id, pubkey, created_at, kind, tags, content, sig });
    liveEventJson.set(event, json);
  }
  return json;
};
// Events a subscription holds while its stored ones are sent; past this they go out at once.
const HELD_MAX = 1000;
// NIP-50 on live events: matchFilter knows nothing about searches.
const matchesLiveSearch = (filter: Filter, event: MetadataEvent): boolean => {
  const search = parseSearch(filter.search);
  return search === null || matchesSearch(search, event);
};
// Time a REQ may spend in the LMDB store.
const STORE_REQ_BUDGET_MS = 4000;

// Answers being given to each connection. Every one holds its events until they are sent, and
// one that was replaced takes a moment to let go.
// A client that opens many at once, or the same one again and again, is served.
const MIN_ANSWERS = 120;
const answersUnderWay: WeakMap<WebSocket, number> = new WeakMap();

const handleReqOrCount = async (socket: ExtendedWebSocket, subId: string, filters: Filter[], type: string) => {
  const underWay = answersUnderWay.get(socket) ?? 0;
  const maxAnswers = Math.max(MIN_ANSWERS, (Number(getConfig(socket.reqInfo.domain, ["relay", "limitation", "max_subscriptions"])) || 10) * 2);
  if (underWay >= maxAnswers) {
    logger.debug(`handleReqOrCount - Too many answers under way: ${subId} |`, socket.reqInfo.ip);
    socketReply(socket, ["CLOSED", subId, "rate-limited: too many requests being answered on this connection"]);
    return;
  }
  answersUnderWay.set(socket, underWay + 1);
  try {
    await openReqOrCount(socket, subId, filters, type);
  } finally {
    answersUnderWay.set(socket, (answersUnderWay.get(socket) ?? 1) - 1);
  }
};

const openReqOrCount = async (socket: ExtendedWebSocket, subId: string, filters: Filter[], type: string) => {
  if (type !== "REQ") return answerReqOrCount(socket, subId, filters, type, () => true);
  let requests = openRequests.get(socket);
  if (!requests) {
    requests = new Map();
    openRequests.set(socket, requests);
  }
  const request = {};
  requests.set(subId, request);
  try {
    await answerReqOrCount(socket, subId, filters, type, () => requests.get(subId) === request);
  } finally {
    if (requests.get(subId) === request) requests.delete(subId);
  }
};

const answerReqOrCount = async (socket: ExtendedWebSocket, subId: string, filters: Filter[], type: string, isCurrent: () => boolean) => {

  if (!filters || !Array.isArray(filters) || filters.length === 0) {
    logger.debug(`handleReqOrCount - No filters provided: ${subId}`);
    await socketSafeSend(socket, ["CLOSED", subId, "unsupported: no filters provided"]);
    return;
  }

  if (subId.length == 0) {
    await socketSafeSend(socket, ["CLOSED", subId, "invalid: subscription id can't be empty"]);
    return;
  }

  // Over the limit the query used to run anyway, and only the live part was dropped (with a
  // NOTICE): refuse it before any work. Reusing an open id replaces it, so it doesn't count.
  const openSubs = subscriptions.get(socket);
  const maxSubscriptions = Number(getConfig(socket.reqInfo.domain, ["relay", "limitation", "max_subscriptions"])) || 10;
  if (type === "REQ" && openSubs && !openSubs.has(subId) && openSubs.size >= maxSubscriptions) {
    logger.debug(`handleReqOrCount - Subscription limit reached: ${subId} |`, socket.reqInfo.ip);
    await socketSafeSend(socket, ["CLOSED", subId, `blocked: at most ${maxSubscriptions} open subscriptions per connection`]);
    return;
  }

  // Private kinds need AUTH. Ask for it instead of dropping the connection (NIP-42).
  if (!isAuthed(socket)) {
    const requestedKinds = filters.flatMap(f => Array.isArray(f?.kinds) ? f.kinds : []);
    if (requestedKinds.some(kind => PRIVATE_KINDS.has(kind))) {
      logger.debug(`handleReqOrCount - Private kinds requested without authentication: ${subId} |`, socket.reqInfo.ip);
      await sendAuthChallenge(socket);
      await socketSafeSend(socket, ["CLOSED", subId, "auth-required: direct messages are only served to their recipients"]);
      return;
    }
  }

  const validFilters = filters.every(filter => validateFilter(filter));
  if (!validFilters) {
    logger.debug(`handleReqOrCount - Invalid filters: ${subId}`);
    await socketSafeSend(socket, ["CLOSED", subId, "unsupported: invalid filters"]);
    return;
  }

  const maxFilters = Number(getConfig(socket.reqInfo.domain, ["relay", "limitation", "max_filters"]));
  if (filters.length > maxFilters) {
    logger.debug(`handleReqOrCount - Too many filters: ${subId}`);
    await socketSafeSend(socket, ["CLOSED", subId, `unsupported: too many filters, max ${maxFilters}`]);
    return;
  }

  if (subId.length > getConfig(socket.reqInfo.domain, ["relay", "limitation", "max_subid_length"])) {
    logger.debug(`handleReqOrCount - Subscription id too long: ${subId}`);
    await socketSafeSend(socket, ["CLOSED", subId, "unsupported: subscription id too long"]);
    return;
  }

  // If sharedDBChunks is not initialized, send EOSE (or 0 for COUNT)
  if (!eventStore.sharedDBChunks && !isServingFromStore()) {
    logger.debug(`handleReqOrCount - SharedDB not initialized: ${subId}`);
    if (type === "COUNT") {
      await socketSafeSend(socket, ["COUNT", subId, { count: 0 }]);
    } else {
      await socketSafeSend(socket, ["EOSE", subId]);
    }
    return;
  }

  // Early discard filters that not match the event store (pubkey or id). Only the memory
  // lookup is skipped: the DB may have older ones, and the subscription still goes live.
  const memoryDiscard = type === "REQ" && filterEarlyDiscard(filters, eventStore);

  const maxLimit = Math.min(Number(getConfig(socket.reqInfo.domain, ["relay", "limitation", "max_limit"])) || 5000, 5000);

  const isIsolated = getConfig(socket.reqInfo.domain, ["relay","isolated"]) === true;
  const clientFilters = [...filters];
  // NIP-01: a filter with limit 0 only wants new events; its stored ones are not looked up.
  const storedFilters = type === "REQ" ? clientFilters.filter(f => f.limit !== 0) : clientFilters;
  // The worker reads the tenant from an extra filter. Only the worker gets it: matchFilter
  // ignores unknown keys, so in the live listener it matched every event.
  const workerFilters: Filter[] = isIsolated ? [...storedFilters, {tenantid: socket.reqInfo.domainId } as any] : [...storedFilters];

  // NIP-45: exact counts (and HLL) for selective filters; the rest use the in-memory count.
  if (type === "COUNT" && await handleCount(socket, subId, clientFilters)) return;

  const scanMemory = (): Promise<StoredEventsResult> => {
    chargeWSConnection(getRateKey(socket), SCAN_COST);
    return getEvents(workerFilters, maxLimit, eventStore.sharedDBChunks);
  };

  // The subscription opens before the stored events are read: one accepted meanwhile waits in
  // `held` and goes out after the EOSE. Opened afterwards, it was in neither.
  const sentIds = new Set<string>();
  let held: MetadataEvent[] | null = [];
  const deliver = (event: MetadataEvent): void => {
    if (socket.bufferedAmount > LIVE_BUFFER_MAX) {
      logger.debug(`handleReqOrCount - Client not reading, closing connection | IP: ${socket.reqInfo.ip}`);
      socket.terminate();
      return;
    }
    const text = `["EVENT",${JSON.stringify(subId)},${getLiveEventJson(event)}]`;
    noteEvent(event.kind, text.length, "live");
    socket.send(text);
  };
  if (type === "REQ") {
    const listener = (event: MetadataEvent): void => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (isIsolated && event.tenantid !== socket.reqInfo.domainId) return;
      if (!canReadEvent(socket, event)) return;
      if (!clientFilters.some((f) => matchFilter(f, event) && matchesLiveSearch(f, event))) return;
      if (held && held.length < HELD_MAX) {
        held.push(event);
        return;
      }
      if (held) sentIds.add(event.id);
      deliver(event);
    };
    if (!addSubscription(subId, socket, listener)) return;
    for (const event of keptAnswers(storedFilters) as MetadataEvent[]) {
      if ((isIsolated && event.tenantid !== socket.reqInfo.domainId) || !canReadEvent(socket, event)) continue;
      sentIds.add(event.id);
      deliver(event);
    }
  }

  try {
   const servedStart = Date.now();
   const tenantFilter = isIsolated ? socket.reqInfo.domainId : undefined;

   // relay.storage = "lmdb": the store has everything accepted so far and hides by itself
   // what this client can't read. Without an answer from it, the engine below gives one.
   const fromStore = storedFilters.length > 0 && isServingFromStore()
     ? await queryRelayStore(storedFilters, maxLimit, { ...getStoreVisibility(socket), tenantid: tenantFilter, budgetMs: STORE_REQ_BUDGET_MS, asText: type === "REQ" }, () => isCurrent() && socket.readyState === WebSocket.OPEN)
     : null;
   if (!isCurrent() || fromStore?.status == "dropped") return;
   if (fromStore?.status == "busy") {
     logger.warn(`handleReqOrCount - Too many reads waiting for the LMDB store: ${subId} |`, socket.reqInfo.ip);
     removeSubscription(subId, socket);
     await socketSafeSend(socket, ["CLOSED", subId, "error: the relay is busy, try again in a moment"]);
     return;
   }
   if (fromStore && fromStore.ms >= STORE_COST_MS) chargeWSConnection(getRateKey(socket), Math.min(STORE_COST_MAX, Math.floor(fromStore.ms / STORE_COST_MS)));
   const storeAnswer: StoredEventsResult | null = fromStore?.status == "success"
     ? { events: fromStore.events as MetadataEvent[], more: fromStore.more, complete: fromStore.complete }
     : null;
   // Each event as it is written in the store, ready to be sent.
   const storedTexts = new Map<string, string>(fromStore?.texts?.map((text, i): [string, string] => [fromStore.events[i].id, text]));
   if (fromStore && !storeAnswer) logger.warn(`handleReqOrCount - The LMDB store did not answer (${fromStore.message})`);
   // Nobody else has its events: an empty answer would be a lie.
   if (!storeAnswer && storedFilters.length > 0 && isStoreOnly()) {
     removeSubscription(subId, socket);
     await socketSafeSend(socket, ["CLOSED", subId, "error: could not read the events, try again in a moment"]);
     return;
   }

   // A discard is only the whole answer for filters by ids or authors.
   const memory: StoredEventsResult = storeAnswer ?? (storedFilters.length == 0
     ? { events: [], more: false, complete: true }
     : memoryDiscard
     ? { events: [], more: false, complete: clientFilters.every(f => (f.ids && f.ids.length > 0) || (f.authors && f.authors.length > 0)) }
     : await getEventsByIdIndex(storedFilters, maxLimit, isIsolated ? socket.reqInfo.domainId : undefined)
       ?? await scanMemory());
   if (!isCurrent()) return;
   const withArchive = storeAnswer ?? await addArchivedEvents(storedFilters, memory, maxLimit, tenantFilter, socket.reqInfo.ip);
   const stored = storeAnswer ?? addPendingEvents(storedFilters, withArchive, maxLimit, tenantFilter);
   // Expired events stay in memory until the next flush, and in the workers' cache for a while.
   const now = Math.floor(Date.now() / 1000);
   // The store left out the events of isolated relays; the engine only tells them apart here.
   const otherTenants = new Set(storeAnswer ? [] : getOtherTenants(socket));
   const eventsList = stored.events.filter(event => canReadEvent(socket, event) && !isExpiredEvent(event, now) && !otherTenants.has(Number((event as MetadataEvent).tenantid)));
   // The store already put a cap on the whole answer.
   const sendLimit = storeAnswer ? Infinity : maxLimit;

   // LMDB shadow: the store hides what canReadEvent hides, and is told when this answer
   // lost events to that after the limit, which the store does before it.
   if (type === "REQ") sampleReqFilters(clientFilters);
   if (type === "REQ" && !storeAnswer) {
     const served = { events: eventsList, more: stored.more, complete: stored.complete && eventsList.length == stored.events.length };
     shadowCompareReq(clientFilters, maxLimit, tenantFilter, served, Date.now() - servedStart, () => getStoreVisibility(socket));
   }

   // NIP-67 hint for the EOSE: "more" when a limit left matching events out, "finish" when
   // every one was sent. Nothing when it can't be told (time budget spent, store still
   // loading, filters the archive isn't read for), and clients paginate as usual.
   const hintable = (storeAnswer != null || eventStore.relayEventsLoaded) && clientFilters.every(f => !f.search && f.limit !== 0);
   // The store doesn't say whether it hid private events, so there a filter that could match them has no "finish".
   const hiddenPrivate = storeAnswer
     ? clientFilters.some(f => !f.kinds || f.kinds.some(kind => PRIVATE_KINDS.has(kind)))
     : stored.events.some(event => PRIVATE_KINDS.has(event.kind) && !canReadEvent(socket, event));
   let eoseHint: string | null = !hintable ? null : stored.more ? "more" : (stored.complete && !hiddenPrivate) ? "finish" : null;

   // NIP-43 membership list: generated and signed on request, only on relays that need membership.
   if (clientFilters.some(f => Array.isArray(f.kinds) && f.kinds.includes(MEMBERSHIP_LIST_KIND)) &&
       getConfig(socket.reqInfo.domain, ["relay", "limitation", "auth_required"]) === true) {
     const membershipList = await getMembershipList(socket.reqInfo.domain);
     if (membershipList && clientFilters.some(f => matchFilter(f, membershipList))) eventsList.unshift(membershipList);
   }
   if (hintable && eventsList.length > sendLimit) eoseHint = "more";

    if (type === "COUNT") {
      // Cut at the limit or by time, there are more than these.
      await socketSafeSend(socket, ["COUNT", subId, stored.more || (storeAnswer && !storeAnswer.complete) ? { count: eventsList.length, approximate: true } : { count: eventsList.length }]);
      return;
    }

    // In groups, each one a single write: one by one, writing took longer than finding them.
    const head = `["EVENT",${JSON.stringify(subId)},`;
    let sent = 0;
    let group: string[] = [];
    let groupSize = 0;
    let aborted = false;
    for (const event of eventsList) {
      if (sent >= sendLimit) break;
      // Went out live while the stored ones were read.
      if (sentIds.has(event.id)) continue;
      sentIds.add(event.id);
      sent++;
      const text = `${head}${storedTexts.get(event.id) ?? JSON.stringify(event)}]`;
      noteEvent(event.kind, text.length, "asked");
      group.push(text);
      groupSize += text.length;
      if (group.length < SEND_GROUP_EVENTS && groupSize < SEND_GROUP_SIZE) continue;
      // Closed or replaced meanwhile: the rest of the answer is let go at once.
      if (!isCurrent()) return;
      if (!await socketSendMany(socket, group, isCurrent)) { aborted = true; break; }
      group = [];
      groupSize = 0;
      await new Promise(resolve => setImmediate(resolve));
    }

    if (!isCurrent()) return;
    if (!aborted) await socketSendMany(socket, [...group, JSON.stringify(eoseHint ? ["EOSE", subId, [eoseHint]] : ["EOSE", subId])], isCurrent);

    // Live from here on. A CLOSE can also arrive while the EOSE is on its way out.
    const waiting = held ?? [];
    held = null;
    if (type === "REQ" && isCurrent()) {
      for (const event of waiting) {
        if (socket.readyState !== WebSocket.OPEN) break;
        if (!sentIds.has(event.id)) deliver(event);
      }
    }

  } catch (error) {
    logger.error(`handleReqOrCount - Failed to process subscription: ${subId}, error: ${error}`);
    if (socket.readyState === WebSocket.OPEN) {
      await socketSafeSend(socket, ["NOTICE", "error: failed to process subscription"]);
      socket.close(1003, "error: failed to process subscription");
    }
  }
};

// Handle CLOSE
const handleClose = (socket: ExtendedWebSocket, subId?: string) => {
  if (subId !== undefined) openRequests.get(socket)?.delete(subId);
  removeSubscription(subId, socket);
};

// Handle AUTH
const handleAuthMessage = async (socket: ExtendedWebSocket, message: ["AUTH", AuthEvent]): Promise<void> => {

  if (!Array.isArray(message) || message.length !== 2) {
    logger.debug(`handleAuthMessage - Malformed AUTH message: ${message}`);
    await socketSafeSend(socket, ["NOTICE", "error: malformed AUTH message"]);
    return;
  }

  const [, authData] = message;

  if (typeof authData !== "object" || authData === null) {
    logger.debug(`handleAuthMessage - Invalid AUTH payload: ${authData}`);
    await socketSafeSend(socket, ["NOTICE", "error: AUTH payload must be an object"]);
    return;
  }

  const authFail = (reason: string) => socketSafeSend(socket, typeof authData.id === "string" ? ["OK", authData.id, false, reason] : ["NOTICE", reason]);

  if (authData.kind !== 22242) {
    logger.debug(`handleAuthMessage - Invalid AUTH event kind: ${authData.kind}`);
    await authFail("invalid: AUTH event must be kind 22242");
    return;
  }

  const relayTag = authData.tags.find(tag => tag[0] === "relay");
  const challengeTag = authData.tags.find(tag => tag[0] === "challenge");

  if (!relayTag || !challengeTag) {
    logger.debug(`handleAuthMessage - Missing relay or challenge tag: ${authData.tags}`);
    await authFail("invalid: missing relay or challenge tag");
    return;
  }

  const challenge = challengeTag[1];
  if (!socket.challenge || socket.challenge !== challenge) {
    logger.debug(`handleAuthMessage - Invalid challenge: ${challenge}`);
    await authFail("invalid: unknown challenge");
    return;
  }

  // The relay tag must name this relay: otherwise an AUTH signed for another relay, which
  // relayed our challenge to the user, would log its operator in here as that user.
  if (!isAuthForRelay(relayTag[1], socket.reqInfo.domain)) {
    logger.debug(`handleAuthMessage - AUTH for another relay: ${relayTag[1]}`);
    await authFail("invalid: the relay tag is not this relay");
    return;
  }

  // NIP-42 suggests ~10 minutes; one minute refused clients with a slow clock.
  const validEvent = await isEventValid(authData, 600, 600);
  if (validEvent.status !== "success") {
    logger.debug(`handleAuthMessage - Invalid AUTH event: ${validEvent.message}`);
    await authFail(`invalid: ${validEvent.message}`);
    return;
  }

  // A relay that requires auth is for members only (NIP-43: registered users, allowed pubkeys
  // and those who joined with an invite code). Otherwise AUTH just proves the pubkey, which is
  // enough to read its own direct messages.
  if (getConfig(socket.reqInfo.domain, ["relay", "limitation", "auth_required"]) == true) {
    if (!await isRelayMember(authData.pubkey)) {
      logger.debug("AUTH failed: pubkey is not a member:", authData.id);
      await authFail("restricted: you are not a member of this relay, join with an invite code (NIP-43)");
      return;
    }
  }

  // Every pubkey counts as authenticated (NIP-42), and the challenge stays valid for the
  // connection, so a client can AUTH with more than one key.
  const pubkeys = authSessions.get(socket) ?? new Set<string>();
  if (!pubkeys.has(authData.pubkey) && pubkeys.size >= MAX_AUTH_PUBKEYS) {
    await authFail("restricted: too many pubkeys on this connection");
    return;
  }
  pubkeys.add(authData.pubkey);
  authSessions.set(socket, pubkeys);
  authedSockets.add(socket);
  socket.reqInfo.pubkey = authData.pubkey;

  await socketSafeSend(socket, ["OK", authData.id, true, ""]);
};

const getRelayStatus = async (req: Request, res: Response, wss: WebSocketServer): Promise<Response> => {

  // Check if the request IP is allowed
  const reqInfo = await isIpAllowed(req);
  if (reqInfo.banned == true) {
      logger.debug(`ServerStatus - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
      return res.status(403).send({"status": "error", "message": reqInfo.comments});
  }

  // Check if current module is enabled
  if (!isModuleEnabled("relay", req.hostname)) {
      logger.debug("ServerStatus - Attempt to access a non-active module:","relay","|","IP:", reqInfo.ip);
      return res.status(403).send({"status": "error", "message": "Module is not enabled"});
  }

  // Check if authorization header is valid
	const eventHeader = await parseAuthHeader(req,"getRelayQueue", true, true, true);
	if (eventHeader.status !== "success") {return res.status(401).send({"status": eventHeader.status, "message" : eventHeader.message});}

  const countries: Record<string, number> = {};
  wss?.clients.forEach(client => {
    const { country } = client as ExtendedWebSocket;
    if (country) countries[country] = (countries[country] || 0) + 1;
  });

  const result : RelayStatusMessage = {
    status: "success",
    message: "Relay status retrieved successfully",
    websocketConnections: wss?.clients.size || 0,
    countries,
    usedMemory: eventStore.sharedDBChunks.reduce((sum, chunk) => sum + getChunkSize(chunk).totalMB, 0),
    queueLength: getRelayQueueLength() || 0,
    workerCount: relayWorkers,
    heavyTasksLength: getRelayHeavyWorkerLength() || 0,
    lightTasksLength: getRelayLightWorkerLength() || 0,
    heavyTasks: getPendingHeavyTasks() || [],
    lightTasks: getPendingLightTasks() || [],
    pendingEvents: eventStore.pending.size || 0,
    pendingDeleteEvents: eventStore.pendingDelete.size || 0

  }

  return res.status(200).send(result);
};

/**
 * NIP-86 relay management API. Served on the relay URL itself for POST requests with
 * Content-Type application/nostr+json+rpc. Auth is NIP-98 from an admin pubkey, and the
 * payload tag must be the sha256 of the exact request body.
 */
const handleNIP86 = async (req: Request, res: Response): Promise<Response> => {

	const reqInfo = await isIpAllowed(req);
	if (reqInfo.banned == true) {
		logger.debug(`handleNIP86 - Attempt to access ${req.path} with unauthorized IP:`, reqInfo.ip);
		return res.status(403).send({ error: reqInfo.comments });
	}

	if (!isModuleEnabled("relay", req.hostname)) {
		logger.debug(`handleNIP86 - Attempt to access a non-active module: relay | IP:`, reqInfo.ip);
		return res.status(403).send({ error: "relay module is not enabled" });
	}

	const body = typeof req.body == "string" ? req.body : "";

	const auth = await parseAuthHeader(req, "nip86", true, true, true);
	if (auth.status != "success" || auth.kind != 27235) {
		logger.debug(`handleNIP86 - Unauthorized: ${auth.message} | IP:`, reqInfo.ip);
		return res.status(401).send({ error: "unauthorized" });
	}
	const bodyHash = crypto.createHash("sha256").update(body, "utf8").digest("hex");
	if (getAuthPayloadTag(req) != bodyHash) {
		logger.debug(`handleNIP86 - Payload tag does not match the body | IP:`, reqInfo.ip);
		return res.status(401).send({ error: "unauthorized: payload tag must be the sha256 of the request body" });
	}

	let call: { method?: unknown, params?: unknown };
	try {
		call = JSON.parse(body);
	} catch {
		return res.status(400).send({ error: "invalid JSON body" });
	}
	const method = typeof call?.method == "string" ? call.method : "";
	const params = Array.isArray(call?.params) ? call.params : [];

	try {
		const outcome = await runMethod(method, params, auth.pubkey);
		logger.info(`handleNIP86 - ${method} by ${auth.pubkey}${outcome.error ? ` failed: ${outcome.error}` : ""} | IP:`, reqInfo.ip);
		res.setHeader("Content-Type", "application/nostr+json+rpc");
		return res.status(200).send(JSON.stringify(outcome.error ? { result: null, error: outcome.error } : { result: outcome.result }));
	} catch (error) {
		logger.error(`handleNIP86 - Internal server error on ${method}: ${error}`);
		return res.status(500).send({ error: "internal server error" });
	}
};

export { handleWebSocketMessage, getRelayStatus, handleNIP86, sendAuthChallenge, takeOwnEvent };