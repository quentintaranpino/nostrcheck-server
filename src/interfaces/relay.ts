import { Event, Filter } from "nostr-tools";
import { WebSocket } from "ws";
import { ResultMessagev2 } from "./server";
import { IpInfo } from "./security";

interface ExtendedWebSocket extends WebSocket {
  challenge?: string;
  isAlive?: boolean;
  country?: string;
  // The site a Cloudflare Worker belongs to. All of them share one address.
  worker?: string;
  reqInfo: IpInfo;
}

const allowedTags = [
  "A",
  "I",
  "a",
  "alt",
  "amt",
  "amount",
  "bid",
  "bookmark",
  "bolt11",
  "bond",
  "blurhash",
  "ciphersuite",
  "challenge",
  "client",
  "clone",
  "comment",
  "communities",
  "content-warning",
  "context",
  "current_participants",
  "d",
  "defer",
  "delegation",
  "del",
  "description",
  "dim",
  "duration",
  "e",
  "E",
  "encrypted",
  "end",
  "end_tzid",
  "endsAt",
  "emoji",
  "expiration",
  "extensions",
  "f",
  "fa",
  "fallback",
  "file",
  "fork",
  "g",
  "goal",
  "h",
  "i",
  "imeta",
  "image",
  "ios",
  "k",
  "K",
  "l",
  "L",
  "layer",
  "location",
  "m",
  "magnet",
  "mint",
  "modules",
  "mls_protocol_version",
  "mute",
  "n",
  "name",
  "network",
  "nonce",
  "no_transform",
  "nuts",
  "option",
  "output",
  "ox",
  "p",
  "P",
  "param",
  "payment_request",
  "pm",
  "polltype",
  "premium",
  "price",
  "proof",
  "proxy",
  "published_at",
  "q",
  "r",
  "rating",
  "request",
  "relay",
  "relays",
  "s",
  "segment",
  "server",
  "size",
  "source",
  "status",
  "subject",
  "summary",
  "t",
  "title",
  "text-track",
  "thumb",
  "tracker",
  "u",
  "url",
  "visibility",
  "web",
  "word",
  "x",
  "y",
  "z",
  "zap",
  "-"
];

interface MetadataEvent extends Event {
  tenantid: number;
  metadata?: { [key: string]: string | string[] };
  // The content is compressed by the relay. Only for the events it keeps in memory.
  compressed?: boolean;
}

interface RelayJob {
  fn: (...args: any[]) => Promise<any> | any;
  args?: any[];
}

interface RelayStatusMessage extends ResultMessagev2 {
  websocketConnections: number;
  // How many come from each country, by its two-letter code (T1 is Tor). Empty without Cloudflare.
  countries: Record<string, number>;
  usedMemory: number;
  queueLength: number;
  workerCount: number;
  heavyTasksLength: number;
  lightTasksLength: number;
  heavyTasks: PendingGetEventsTask[];
  lightTasks: PendingGetEventsTask[];
  pendingEvents: number;
  pendingDeleteEvents: number;
}

interface PendingGetEventsTask {
  id: string; 
  filters: Filter[];
  enqueuedAt: number;
}

interface SharedChunk {
  id: string;           
  isActive: boolean;    
  buffer: SharedArrayBuffer;
  indexMap: Uint32Array;
  timeRange: {
    min: number;
    max: number;
  };
  usedBytes?: number; 
}

const CHUNK_SIZE = 20000; 

interface RelayEvents {
  pending: Map<string, MetadataEvent>;
  pendingDelete: Map<string, MetadataEvent>;
  eventIndex: Map<string, EventIndex>;
  sharedDBChunks: SharedChunk[];
  relayEventsLoaded: boolean;
  globalIds: Set<string>;
  globalPubkeys: Set<string>;
  globalExpirable: Set<string>;
  // created_at below which events are only in the DB (0 = everything in memory)
  memoryHorizon: number;
  // Accepted events older than the horizon, waiting for the next persistEvents to reach the DB
  pendingArchive: Map<string, MetadataEvent>;
  // "pubkey:kind" -> ids of replaceable events in eventIndex (may hold stale ids)
  replaceableIndex: Map<string, Set<string>>;
}

interface EventIndex {
  id: string;     
  tenantid: number;
  chunkIndex: number;  
  position: number;    
  processed: boolean;   
  created_at: number;   
  kind?: number;       
  pubkey?: string;
  expiration?: number;
}

const eventStore: RelayEvents = {
  pending: new Map<string, MetadataEvent>(),
  pendingDelete: new Map<string, MetadataEvent>(),
  eventIndex: new Map<string, EventIndex>(),
  sharedDBChunks: [],
  relayEventsLoaded: false,
  globalIds: new Set<string>(),
  globalPubkeys: new Set<string>(),
  globalExpirable: new Set<string>(),
  memoryHorizon: 0,
  pendingArchive: new Map<string, MetadataEvent>(),
  replaceableIndex: new Map<string, Set<string>>(),
};

// What a stored-events lookup returned, and what it knows about the rest (NIP-67):
// `more` when matching events were left out for sure, `complete` when there are none left.
interface StoredEventsResult {
  events: Event[];
  more: boolean;
  complete: boolean;
}

// The events a filter matches, for the answers that only need to know which ones they are.
type EventRecords = { id: string, created_at: number, pubkey: string }[];
type CollectedRecords = { records: EventRecords } | { error: string, tooBig?: boolean, partial?: EventRecords };

type WSConnectionBucket = { 
  tokens: number; 
  lastRefill: number; 
  overflows: number,
  lastSeen: number
}; 

export {  CollectedRecords, 
          EventRecords, 
          ExtendedWebSocket, 
          allowedTags, 
          SharedChunk, 
          PendingGetEventsTask, 
          RelayJob, 
          RelayStatusMessage, 
          MetadataEvent, 
          EventIndex, 
          RelayEvents,
          StoredEventsResult,
          eventStore, 
          CHUNK_SIZE,
          WSConnectionBucket };