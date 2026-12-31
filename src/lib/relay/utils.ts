import LZString from "lz-string";
import WebSocket from "ws";
import { Filter } from "nostr-tools";
import { NIP01_event, NIP01_Filter, HEX64 } from "../../interfaces/nostr.js";
import { getTextLanguage } from "../language.js";
import { EventIndex, MetadataEvent, RelayEvents, SharedChunk } from "../../interfaces/relay.js";
import crypto from "crypto";

/**
 * Compress the content of an event kept in memory. The mark goes in `compressed`, outside the
 * content: a client can write anything there, so nothing in it tells what the relay did.
 * @param e Event to compress
 * @returns Compressed event or original if compression is not beneficial
 */
const compressEvent = async (e: MetadataEvent): Promise<MetadataEvent> => {
    try {
        // Already compressed: a chunk rebuild decodes events with their compressed content
        // and used to compress all of it again, only to throw the result away.
        if (!e.content || e.compressed) return e;
        const compressed = LZString.compressToBase64(e.content);
        if (!compressed || e.content.length <= compressed.length) return e;
        return { ...e, content: compressed, compressed: true };
    } catch {
        return e;
    }
};

/**
 * An event as its client sent it, whether the relay keeps it compressed or not.
 * @param e Event to decompress
 * @returns The same event when it was not compressed
 */
const expandEvent = <T extends MetadataEvent>(e: T): T => {
    if (!e.compressed) return e;
    const { compressed: _compressed, ...event } = e;
    try {
        return { ...event, content: LZString.decompressFromBase64(e.content) ?? e.content } as T;
    } catch {
        return event as T;
    }
};

const decompressEvent = async (e: MetadataEvent): Promise<MetadataEvent> => expandEvent(e);

/**
 * Parse a relay message using NIP01_event schema
 * @param data Raw data to parse
 * @returns Parsed data or null if parsing fails
 */
const parseRelayMessage = (data: WebSocket.RawData): ReturnType<typeof NIP01_event.safeParse>["data"] | null => {
  try {
    const message = JSON.parse(data.toString());
    const result = NIP01_event.safeParse(message);
    return result.success ? result.data : null;
  } catch {
    return null; 
  }
};


/**
 * Validate a filter object against the NIP01_Filter schema
 * @param filter Filter object to validate
 * @returns True if valid, false otherwise
 */
const validateFilter = (filter: unknown): boolean => {
  try {
    if (!filter || typeof filter !== 'object') return false;
    const result = NIP01_Filter.safeParse(filter);
    if (!result.success) return false;
    // A since after its until matches nothing and that is its answer: refused, it took the good
    // filters of the same REQ with it.

    // matchFilter reads every key that starts with #, whatever its length: all of them have to
    // be lists of strings, or it throws in the middle of a broadcast.
    for (const key in result.data) {
      if (!key.startsWith('#')) continue;
      const tagValues: unknown = result.data[key];
      if (tagValues === undefined) continue;
      if (!Array.isArray(tagValues) || !tagValues.every(v => typeof v === 'string')) return false;
      if ((key === '#e' || key === '#p') && !tagValues.every(v => HEX64.test(v))) return false;
    }

    return true;
  } catch {
    return false;
  }
};

const parseEventMetadata = async (event: MetadataEvent): Promise<[string, string, string, number, (string | null), string][]> => {
  const metadata: [string, string, string, number, (string | null), string][] = [];
  let position = 0;
  const now = Math.floor(Date.now() / 1000);

  // Extract language
  if (event.kind === 1 || event.kind === 30023) {
    const eventContent = (await decompressEvent(event)).content || "";
    const eventLanguange = getTextLanguage(eventContent || "");
    if (eventLanguange) {
      metadata.push([event.id, "language", eventLanguange, position, null, now.toString()]);
    }
  }

  return metadata;
};

const fillEventMetadata = async (event: MetadataEvent): Promise<MetadataEvent> => {
  const metaRows = await parseEventMetadata(event); 
  const metaObj: { [key: string]: string | string[] } = {};

  metaRows.forEach(row => {
    const key = row[1];
    const value = row[2];
    if (metaObj[key] === undefined) {
      metaObj[key] = value;
    } else {
      if (Array.isArray(metaObj[key])) {
        if (!metaObj[key].includes(value)) {
          metaObj[key] = [...metaObj[key] as string[], value];
        }
      } else {
        if (metaObj[key] !== value) {
          metaObj[key] = [metaObj[key] as string, value];
        }
      }
    }
  });

  return { ...event, metadata: metaObj };
};


/**
 * Decodes an event from the SharedArrayBuffer starting at a given offset.
 * Returns the decoded event along with the new offset after reading.
 *
 * Event layout:
 * 1. created_at    : 4 bytes
 * 2. flags         : 4 bytes (1: the content is compressed)
 * 3. contentSize   : 4 bytes
 * 4. kind          : 4 bytes
 * 5. pubkey        : 32 bytes
 * 6. sig           : 64 bytes
 * 7. id            : 32 bytes
 * 8. tagsSize      : 4 bytes
 * 9. tags          : tagsSize bytes (variable, JSON)
 * 10. content      : contentSize bytes (variable, UTF-8)
 * 11. tenantCode   : 1 byte  (0–255 numeric code)
 * 12. metadataSize : 4 bytes
 * 13. metadata     : metadataSize bytes (variable, JSON)
 *
 * A content marked as compressed is decompressed, unless `raw` is set.
 */
const CHUNK_COMPRESSED = 1;
const hexTable = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const textDecoder = new TextDecoder();

const decodeEvent = async (
  sharedDB: SharedArrayBuffer,
  view: DataView,
  offset: number,
  raw: boolean = false
): Promise<{ event: MetadataEvent; newOffset: number }> => {
  const { header, offset: offsetAfterHeader } = decodeEventHeaders(sharedDB, view, offset);
  offset = offsetAfterHeader;
  const { created_at, id, kind, pubkey, sig, contentSize, compressed } = header;

  // 8. tagsSize (4 bytes)
  const tagsSize = view.getUint32(offset, true);
  offset += 4;

  // 9. tags (variable)
  const tagsBytes = new Uint8Array(sharedDB, offset, tagsSize);
  let tags: any;
  try {
    tags = JSON.parse(textDecoder.decode(tagsBytes));
  } catch {
    tags = [];
  }
  offset += tagsSize;

  // 10. content (variable)
  const contentBytes = new Uint8Array(sharedDB, offset, contentSize);
  const content = textDecoder.decode(contentBytes);
  offset += contentSize;

  // 11. tenantCode (1 byte)
  const codeNum = view.getUint8(offset);
  offset += 1;
  const tenantid = Number(codeNum) || 0;

  // 12. metadataSize (4 bytes)
  const metadataSize = view.getUint32(offset, true);
  offset += 4;

  // 13. metadata (variable)
  let metadata: any = {};
  if (metadataSize > 0) {
    const metadataBytes = new Uint8Array(sharedDB, offset, metadataSize);
    try {
      metadata = JSON.parse(textDecoder.decode(metadataBytes));
    } catch {
      metadata = {};
    }
    offset += metadataSize;
  }

  let event: MetadataEvent = { created_at, id, kind, pubkey, sig, tags, content, metadata, tenantid };
  if (compressed) event.compressed = true;
  if (!raw) event = expandEvent(event);

  return { event, newOffset: offset };
};

/**
 * Decodes an event from a shared memory chunk.
 * The event is decoded based on the header information.
 * 
 * @param buffer - SharedArrayBuffer containing the chunk data.
 * @param view - DataView object for the buffer.
 * @param offset - Offset of the event in the buffer.
 * @returns A promise that resolves to the decoded event.
 */
const decodeEventHeaders = (sharedDB: SharedArrayBuffer, view: DataView, offset: number) => {
  const readHexString = (byteLength: number) => {
    const bytes = new Uint8Array(sharedDB, offset, byteLength);
    let hex = '';
    for (let i = 0; i < byteLength; i++) hex += hexTable[bytes[i]];
    offset += byteLength;
    return hex;
  };

  // 1. created_at (4 bytes)
  const created_at = view.getInt32(offset, true);
  offset += 4;

  // 2. flags (4 bytes)
  const compressed = (view.getUint32(offset, true) & CHUNK_COMPRESSED) !== 0;
  offset += 4;

  // 3. contentSize (4 bytes)
  const contentSize = view.getUint32(offset, true);
  offset += 4;

  // 4. kind (4 bytes)
  const kind = view.getInt32(offset, true);
  offset += 4;

  // 5. pubkey (32 bytes)
  const pubkey = readHexString(32);

  // 6. sig (64 bytes)
  const sig = readHexString(64);

  // 7. id (32 bytes)
  const id = readHexString(32);
  
  return { header: { created_at, kind, pubkey, id, sig, contentSize, compressed }, offset };
};

/**
 * Encodes a single event into the SharedArrayBuffer starting at the given offset.
 * Uses a 1-byte tenant code instead of variable-length encoding for performance.
 * Returns the new offset after writing the event.
 *
 * Event layout:
 * 1. created_at    : 4 bytes
 * 2. flags         : 4 bytes (1: the content is compressed)
 * 3. contentSize   : 4 bytes
 * 4. kind          : 4 bytes
 * 5. pubkey        : 32 bytes
 * 6. sig           : 64 bytes
 * 7. id            : 32 bytes
 * 8. tagsSize      : 4 bytes
 * 9. tags          : tagsSize bytes (variable, JSON)
 * 10. content      : contentSize bytes (variable, UTF-8)
 * 11. tenantid     : 1 byte  (0–255 mapped from domain)
 * 12. metadataSize : 4 bytes
 * 13. metadata     : metadataSize bytes (variable, JSON)
 *
 * Note: Assumes buffer has sufficient space and tenant code fits in one byte.
 */
export const encodeEvent = async (
  event: MetadataEvent,
  view: DataView,
  buffer: SharedArrayBuffer,
  offset: number
): Promise<number> => {
  // Encode content and tags as UTF-8/JSON.
  const encodedContent = new TextEncoder().encode(event.content);
  const contentSize = encodedContent.length;

  const encodedTags = new TextEncoder().encode(JSON.stringify(event.tags));
  const tagsSize = encodedTags.length;

  const encodedMetadata = event.metadata
    ? new TextEncoder().encode(JSON.stringify(event.metadata))
    : new Uint8Array(0);
  const metadataSize = encodedMetadata.length;

  // 1. created_at (4 bytes)
  view.setInt32(offset, event.created_at, true);
  offset += 4;

  // 2. flags (4 bytes)
  view.setUint32(offset, event.compressed ? CHUNK_COMPRESSED : 0, true);
  offset += 4;

  // 3. contentSize (4 bytes)
  view.setUint32(offset, contentSize, true);
  offset += 4;

  // 4. kind (4 bytes)
  view.setInt32(offset, event.kind, true);
  offset += 4;

  // 5. pubkey (32 bytes)
  const pubkeyBytes = Buffer.from(event.pubkey, "hex");
  new Uint8Array(buffer, offset, 32).set(pubkeyBytes);
  offset += 32;

  // 6. sig (64 bytes)
  const sigBytes = Buffer.from(event.sig, "hex");
  new Uint8Array(buffer, offset, 64).set(sigBytes);
  offset += 64;

  // 7. id (32 bytes)
  const idBytes = Buffer.from(event.id, "hex");
  new Uint8Array(buffer, offset, 32).set(idBytes);
  offset += 32;

  // 8. tagsSize (4 bytes)
  view.setUint32(offset, tagsSize, true);
  offset += 4;

  // 9. tags (variable length)
  new Uint8Array(buffer, offset, tagsSize).set(encodedTags);
  offset += tagsSize;

  // 10. content (variable length)
  new Uint8Array(buffer, offset, contentSize).set(encodedContent);
  offset += contentSize;

  // 11. tenantid (1 byte)
  let codeNum = Number(event.tenantid);
  if (isNaN(codeNum) || codeNum < 0 || codeNum > 255) {
    codeNum = 0;
  }
  view.setUint8(offset, codeNum);
  offset += 1;

  // 12. metadataSize (4 bytes)
  view.setUint32(offset, metadataSize, true);
  offset += 4;

  // 13. metadata (variable length)
  new Uint8Array(buffer, offset, metadataSize).set(encodedMetadata);
  offset += metadataSize;

  return offset;
};

const expandBuffer = (oldBuffer: SharedArrayBuffer, newSize: number): SharedArrayBuffer => {
  const newBuffer = new SharedArrayBuffer(newSize);
  new Uint8Array(newBuffer).set(new Uint8Array(oldBuffer));
  return newBuffer;
};

// How long a chunk encode or decode keeps the event loop before giving it a turn.
// A turn lets a request in flight advance one I/O round trip, so the slice is
// what each of its Redis or DB calls costs meanwhile: at 25 ms a WebSocket
// upgrade or a blob GET took over half a second whenever a chunk was being
// rebuilt, which is once a minute. Shorter slices don't make the rebuild longer.
const LOOP_SLICE_MS = 1;

// With yieldToLoop the loop gives the event loop a turn every LOOP_SLICE_MS. Encoding a
// 20,000 event chunk (compression included) holds it for 8-13 s otherwise, and
// the boot load does it once per chunk. Only for callers that own the events.
const encodeEvents = async (events: MetadataEvent[], yieldToLoop: boolean = false, compress: boolean = true): Promise<{ buffer: SharedArrayBuffer; indexMap: Uint32Array; usedBytes: number }> => {
  let slice = Date.now();
  const estimatedSize = Math.max(1 * 1024 * 1024, events.length * 2048);
  let bufferSize = estimatedSize; 
  let buffer = new SharedArrayBuffer(bufferSize);
  let view = new DataView(buffer);
  // Shared like the buffer: a plain array was copied to every worker on each REQ.
  const indexMap = new Uint32Array(new SharedArrayBuffer(Math.max(1, events.length) * 4), 0, events.length);
  let offset = 0;

  // Fixed header size is 153 bytes (for the fixed-length fields)
  for (let i = 0; i < events.length; i++) {
    let event = events[i];

    if (yieldToLoop && Date.now() - slice > LOOP_SLICE_MS) {
      await new Promise(resolve => setImmediate(resolve));
      slice = Date.now();
    }

    if (compress && event.content.length > 64 && !event.compressed) {
      event = await compressEvent(event);
    }

    // Encode sizes and calculate requiredSize
    const encodedContent = new TextEncoder().encode(event.content);
    const contentSize = encodedContent.length;

    const encodedTags = new TextEncoder().encode(JSON.stringify(event.tags));
    const tagsSize = encodedTags.length;

    const encodedMetadata = event.metadata
      ? new TextEncoder().encode(JSON.stringify(event.metadata))
      : new Uint8Array(0);
    const metadataSize = encodedMetadata.length;

    const requiredSize = offset + 153 + tagsSize + contentSize + metadataSize;
    if (requiredSize > buffer.byteLength) {
      bufferSize = Math.ceil(requiredSize * 1.2);
      buffer = expandBuffer(buffer, bufferSize);
      view = new DataView(buffer);
    }

    indexMap[i] = offset;
    offset = await encodeEvent(event, view, buffer, offset);
  }

  if (offset < buffer.byteLength * 0.8) { 
    const compactBuffer = new SharedArrayBuffer(offset);
    new Uint8Array(compactBuffer).set(new Uint8Array(buffer, 0, offset));
    buffer = compactBuffer;
  }

  return { buffer, indexMap, usedBytes: offset }; 

};

/**
 * Encode an array of MetadataEvent objects into a shared memory chunk.
 * This function sorts the events by created_at timestamp in descending order,
 * encodes the events into a shared memory buffer, and generates an index map
 * to quickly locate each event in the buffer.
 *
 * @param events - The array of MetadataEvent objects to encode.
 * @returns A SharedChunk object containing the encoded events and index map.
 */
const encodeChunk = async (events: MetadataEvent[], yieldToLoop: boolean = false, compress: boolean = true): Promise<SharedChunk> => {
  if (events.length === 0) {
    return { 
              id: crypto.randomUUID(),
              isActive: false,  
              buffer: new SharedArrayBuffer(0), 
              indexMap: new Uint32Array(0), 
              timeRange: { min: 0, max: 0 }, 
              usedBytes: 0 
            };
  }
  events.sort((a, b) => b.created_at - a.created_at);
  const { buffer, indexMap, usedBytes } = await encodeEvents(events, yieldToLoop, compress);
  const newTimeRange = {
    max: events[0].created_at,
    min: events[events.length - 1].created_at,
  };
  return { 
    id: crypto.randomUUID(),
    isActive: false,
    buffer, 
    indexMap, 
    timeRange: newTimeRange, 
    usedBytes 
  };
}

/**
 * Decode all events from a shared memory chunk.
 * This function reverses the process of encodeChunk/encodeEvents,
 * returning an array of MetadataEvent from the given chunk.
 *
 * @param chunk - The shared memory chunk to decode.
 * @returns A Promise that resolves to an array of decoded MetadataEvent objects.
 */
// raw keeps compressed content as stored. The main thread only decodes
// whole chunks to rebuild them or to read ids, and decompressing 20000 events to
// compress them straight back held it at 100% CPU every flush.
const decodeChunk = async (chunk: SharedChunk, raw: boolean = false): Promise<MetadataEvent[]> => {
  const events: MetadataEvent[] = [];
  const view = new DataView(chunk.buffer);
  // Only the main thread decodes whole chunks (persist, unpersist, eviction). A full chunk
  // takes seconds, so hand the event loop back every LOOP_SLICE_MS like encodeEvents does.
  let slice = Date.now();
  for (let i = 0; i < chunk.indexMap.length; i++) {
    const { event } = await decodeEvent(chunk.buffer, view, chunk.indexMap[i], raw);
    events.push(event);
    if (Date.now() - slice > LOOP_SLICE_MS) {
      await new Promise(resolve => setImmediate(resolve));
      slice = Date.now();
    }
  }
  return events;
};


/**
 * Update a chunk by adding or removing events.
 *
 * @param chunk - The shared memory chunk to update.
 * @param events - Events to add or remove.
 * @param mode - 'add' to include new events, 'remove' to exclude them.
 * @returns The updated SharedChunk.
 */
const updateChunk = async (
  chunk: SharedChunk,
  events: MetadataEvent[],
  mode: "add" | "remove" = "add",
  order?: string[]
): Promise<SharedChunk> => {
  const existingEvents = await decodeChunk(chunk, true);

  let updatedEvents: MetadataEvent[];

  if (mode === "add") {
    const combined = [...existingEvents, ...events];
    updatedEvents = Array.from(new Map(combined.map(e => [e.id, e])).values());
  } else {
    const idsToRemove = new Set(events.map(e => e.id));
    updatedEvents = existingEvents.filter(e => !idsToRemove.has(e.id));
  }

  updatedEvents.sort((a, b) => b.created_at - a.created_at);

  // Rebuilding a chunk of 20000 events blocked the loop 10-20 s every minute in
  // production once the active chunk filled up; yield while encoding. No
  // compression: stored events already went through it, and new ones were
  // compressed by handleEvent (encrypted content never shrinks, so trying again
  // on every rebuild was pure CPU).
  const rebuilt = await encodeChunk(updatedEvents, true, false);
  rebuilt.isActive = chunk.isActive;
  // The ids in the order they were written (encodeChunk sorts the list in place), for
  // callers that reindex positions: decoding the chunk again just to read them was a
  // third of the work of every flush.
  if (order) for (const event of updatedEvents) order.push(event.id);
  return rebuilt;
};


/**
 * Retrieves an event by its ID from the event index.
 * This function looks up an event by its ID in the event index,
 * returning the event if found, or null if not found.
 *
 * @param id - The ID of the event to retrieve.
 * @returns A Promise that resolves to the Event object, or null if not found.
 */
const getEventById = async (id: string, eventStore : RelayEvents): Promise<MetadataEvent | null> => {
  const indexEntry = eventStore.eventIndex.get(id);
  if (!indexEntry) return null;
  
  const chunk = eventStore.sharedDBChunks[indexEntry.chunkIndex];
  if (!chunk) return null;

  const position = indexEntry.position;
  if (position >= chunk.indexMap.length) return null;
  
  const view = new DataView(chunk.buffer);
  const offset = chunk.indexMap[position];
  const { event } = await decodeEvent(chunk.buffer, view, offset);
  
  if (event.id !== id) {
    return null;
  }
  
  return event;
};

/**
 * Retrieves events from the event store by a time range.
 * This function retrieves all events from the event store that fall within
 * the specified time range, optionally filtering by a custom filter function.
 *
 * @param startTime - The start of the time range.
 * @param endTime - The end of the time range.
 * @param eventStore - The event store containing the events.
 * @param filter - An optional filter function to apply to each event.
 * @returns A Promise that resolves to an array of Event objects.
 */
const getEventsByTimerange = async (startTime: number, endTime: number, eventStore: RelayEvents, filter?: (entry: EventIndex) => boolean): Promise<MetadataEvent[]> => {
  // Millions of entries: walk them without copying the index, and let the loop breathe.
  const matchingEntries: [string, EventIndex][] = [];
  let seen = 0;
  for (const [id, entry] of eventStore.eventIndex) {
    if (entry.created_at >= startTime && entry.created_at <= endTime && (!filter || filter(entry))) {
      matchingEntries.push([id, entry]);
    }
    if (++seen % 50000 === 0) await new Promise(resolve => setImmediate(resolve));
  }
  
  if (matchingEntries.length === 0) return [];
  
  const entriesByChunk = new Map<number, {position: number, id: string}[]>();
  
  for (const [id, entry] of matchingEntries) {
    if (!entriesByChunk.has(entry.chunkIndex)) {
      entriesByChunk.set(entry.chunkIndex, []);
    }
    entriesByChunk.get(entry.chunkIndex)!.push({
      position: entry.position,
      id
    });
  }
  
  const results: MetadataEvent[] = [];
  
  await Promise.all(Array.from(entriesByChunk.entries()).map(async ([chunkIndex, entries]) => {
    const chunk = eventStore.sharedDBChunks[chunkIndex];
    if (!chunk) return;
    
    const view = new DataView(chunk.buffer);
    
    for (const entry of entries) {
      if (entry.position >= chunk.indexMap.length) continue;
      
      try {
        const { event } = await decodeEvent(chunk.buffer, view, chunk.indexMap[entry.position]);
        const { metadata, ...eventWithoutMetadata } = event;
        results.push(eventWithoutMetadata);
      } catch (error) {
        console.error(`getEventsByTimerange - Error decoding event in chunk ${chunkIndex}, position ${entry.position}:`, error);
      }
    }
  }));
  
  return results;
};

/**
 * Discard events based on the provided filters.
 * This function discards events early based on the provided filters,
 * returning true if the event should be discarded, or false if it should be included.
 *
 * @param filters - The filters to apply.
 * @param eventStore - The event store containing the events.
 * @returns True if the event should be discarded, false if it should be included.
 */
const filterEarlyDiscard = (filters: Filter[], eventStore: RelayEvents): boolean => {
  let discard = false;
  for (const filter of filters) {
    // Filters are OR'ed: one that asks for anything else has to be looked up.
    if (!filter.ids?.length && !filter.authors?.length) return false;
    if (filter.ids?.length) {
      discard = true;
      if (filter.ids.some(id => eventStore.globalIds.has(id))) {
        return false; 
      }
    }
    if (filter.authors?.length) {
      discard = true;
      if (filter.authors.some(author => eventStore.globalPubkeys.has(author))) {
        return false; 
      }
    }
  }
  return discard;
};

/**
 * Get the size of a shared memory chunk.
 * This function calculates the size of a shared memory chunk in bytes,
 * including the size of the buffer, index map, and overhead.
 * 
 * @param chunk - The shared memory chunk to measure.
 * @returns An object containing the size of the chunk in bytes, KB, and MB.
 */
function getChunkSize(chunk: SharedChunk) {
  const bufferSize = chunk.usedBytes || chunk.buffer.byteLength;
  const indexMapSize = chunk.indexMap.length * 4;
  const overheadSize = 100; 
  
  return {
    bufferBytes: bufferSize,
    indexMapBytes: indexMapSize,
    totalBytes: bufferSize + indexMapSize + overheadSize,
    totalKB: Math.round((bufferSize + indexMapSize + overheadSize) / 1024),
    totalMB: Math.round((bufferSize + indexMapSize + overheadSize) / 1024 / 1024),
    eventsCount: chunk.indexMap.length,
    bufferUtilization: chunk.usedBytes ? 
      `${(chunk.usedBytes / chunk.buffer.byteLength * 100).toFixed(1)}%` : 
      'Unknown'
  };
}

/**
 * Creates a stable hash for a filter to detect duplicates.
 */
const createFilterHash = (filter: Filter): string => {
  const normalized: any = {};
  let timeBucket = 60; 

  if (filter.since !== undefined && filter.until !== undefined) {
    const range = filter.until - filter.since;
    if (range > 30 * 86400) { // 30 days
      timeBucket = 172800;  // 2 day
    } else if (range > 7 * 86400) { // 7 days
      timeBucket = 40320 ; // 11.2 hours
    } else if (range > 2 * 86400) { // 2 days
      timeBucket = 11520; // 3.2 hours
    } else if (range > 12 * 3600) { // 12 hours
      timeBucket = 2880 ; // 48 minutes
    } else if (range > 2 * 3600) { // 2 hours
      timeBucket = 480 ; // 8 minutes
    } else if (range > 3600) { // 1 hour
      timeBucket = 240 ; // 4 minutes
    } else {
      timeBucket = 60; // 1 minute
    }
  }

  // Adjust time bucket for search queries 50% more.
  if (filter.search) {
    timeBucket = Math.floor(timeBucket * 1.5);
  }

  if (filter.since !== undefined) {
    normalized.since = Math.floor(filter.since / timeBucket) * timeBucket;
  }
  if (filter.until !== undefined) {
    normalized.until = Math.floor(filter.until / timeBucket) * timeBucket;
  }

  if (filter.kinds) {
    normalized.kinds = [...filter.kinds].sort().join(',');
  }
  
  if (filter.authors) {
    const authorsString = filter.authors.sort().join(',');
    normalized.authors = crypto.createHash('sha256').update(authorsString).digest('hex');
  }
  
  if (filter.ids) {
    const idsString = [...filter.ids].sort().join(',');
    normalized.ids = crypto.createHash('sha256').update(idsString).digest('hex');
  }

  for (const key in filter) {
    if (key.startsWith('#') && Array.isArray(filter[key as keyof Filter])) {
      const values = [...(filter[key as keyof Filter] as string[])].sort().join(',');
      normalized[key] = crypto.createHash('sha256').update(values).digest('hex');
    }
  }

  if (filter.search) {
    normalized.search = filter.search.toLowerCase().trim();
  }

  // Generate final hash
  const normalizedString = JSON.stringify(normalized);
  return crypto.createHash('sha256').update(normalizedString).digest('hex');
};


const dynamicTimeout = (filters: Filter[], isHeavy: boolean, lightQueueLength: number, heavyQueueLength: number) : number => {
   
    let timeout = isHeavy ? 1500 : 500;
    
    if (isHeavy && heavyQueueLength > 10) {
      timeout = Math.max(25, timeout - (heavyQueueLength * 25));
    } else if (!isHeavy && lightQueueLength > 20) {
      timeout = Math.max(25, timeout - (lightQueueLength * 5));
    }
    
    const hasSpecificIds: boolean = filters.some((f: Filter) => f.ids && f.ids.length > 0);
    const hasSpecificAuthors: boolean = filters.some((f: Filter) => f.authors && f.authors.length > 0 && f.authors.length < 5);
    
    if (hasSpecificIds || hasSpecificAuthors) {
      timeout *= 1.3; 
    }
    
    timeout = Math.min(timeout, isHeavy ? 1500 : 500);
    return timeout;
}

export {  expandEvent,
          compressEvent, 
          decompressEvent, 
          parseRelayMessage, 
          parseEventMetadata, 
          fillEventMetadata, 
          encodeChunk,
          decodeChunk, 
          updateChunk,
          getEventById, 
          getEventsByTimerange,
          validateFilter,
          getChunkSize,
          decodeEvent, 
          filterEarlyDiscard,
          createFilterHash,
          dynamicTimeout
        };
