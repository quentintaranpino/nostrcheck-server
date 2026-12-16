import { Filter, matchFilter, Event } from "nostr-tools";
import workerpool from "workerpool";

import { createFilterHash, decodeEvent } from "../utils.js";
import { MetadataEvent, SharedChunk, StoredEventsResult } from "../../../interfaces/relay.js";
import { RedisService } from "../../redis/core.js";
import { initGlobalConfig } from "../../config/core.js";
import { initRedis } from "../../redis/client.js";

const FILTER_RESULT_TTL = 120;

let redisWorker: RedisService | null = null;

/**
 * Initializes the worker with a Redis connection and global configuration.
 * 
**/
const initWorker = async (): Promise<void> => {

  if (redisWorker !== null) {
    return;
  }

  await initGlobalConfig();

  // Shared namespace on purpose: chunk headers and filter results are identical for every
  // worker, so an isolated prefix per worker multiplied the cache by the pool size and left
  // the previous run's keys orphaned on restart.
  redisWorker = await initRedis(2, false);
  if (!redisWorker) {
    throw new Error("Redis server not available. Cannot start the worker, please check your configuration.");
  }

};

// Event header layout in a chunk (see encodeEvent): created_at, index, contentSize and kind
// (4 bytes each), then pubkey (32), sig (64) and id (32). The size of the tags (4 bytes)
// and the tags as JSON follow.
const HEADER_KIND_OFFSET = 12;
const HEADER_PUBKEY_OFFSET = 16;
const HEADER_ID_OFFSET = 112;
const HEADER_SIZE = 144;
// Above this many values a tag filter is left to matchFilter alone.
const TAG_NEEDLES_MAX = 32;

type HexKeys = Map<number, Uint8Array[]>;

interface HeaderFilter {
  kinds: Set<number> | null;
  authors: HexKeys | null;
  ids: HexKeys | null;
  tags: Buffer[][] | null;
}

interface HeaderMatches {
  offsets: number[];
  times: number[];
}

/**
 * Indexes 32-byte hex values (pubkeys, ids) by their first 4 bytes, to compare them with
 * the bytes of a chunk without building a string per event.
 *
 * @param values - Hex strings of a filter. Anything that isn't 64 lowercase hex characters
 * can't match a stored event and is left out.
 * @returns The keys by their first 4 bytes.
 */
const buildHexKeys = (values: string[]): HexKeys => {
  const keys: HexKeys = new Map();
  for (const value of values) {
    if (typeof value != "string" || !/^[0-9a-f]{64}$/.test(value)) continue;
    const bytes = new Uint8Array(Buffer.from(value, "hex"));
    const head = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
    const list = keys.get(head);
    if (list) list.push(bytes);
    else keys.set(head, [bytes]);
  }
  return keys;
};

/**
 * Byte sequences that the stored tags of an event must contain to match the tag filters
 * (#e, #p, #t...). Tags are stored as JSON.stringify(event.tags), so a tag ["p", value]
 * is always written as the text `["p","value"` followed by its closing bracket or more items.
 * It only rules events out: the ones it keeps still go through matchFilter.
 *
 * @param filter - Filter object.
 * @returns One list of sequences per tag filter (any of them is enough), or null when
 * there is nothing safe to look for.
 */
const buildTagNeedles = (filter: Filter): Buffer[][] | null => {
  const groups: Buffer[][] = [];
  let total = 0;
  for (const [key, values] of Object.entries(filter)) {
    if (key[0] != "#" || !values) continue;
    if (!Array.isArray(values) || values.some(value => typeof value != "string")) return null;
    total += values.length;
    if (total > TAG_NEEDLES_MAX) return null;
    const name = key.slice(1);
    groups.push(values.map(value => Buffer.from(JSON.stringify([name, value]).slice(0, -1), "utf8")));
  }
  return groups.length > 0 ? groups : null;
};

/**
 * Prepares the part of a filter that can be answered without decoding the event: kinds,
 * authors and ids from the header, and tag values from the raw tags.
 *
 * @param filter - Filter object.
 * @returns The header filter, with null for the fields the filter doesn't restrict.
 */
const buildHeaderFilter = (filter: Filter): HeaderFilter => {
  return {
    kinds: filter.kinds ? new Set(filter.kinds) : null,
    authors: filter.authors && filter.authors.length > 0 ? buildHexKeys(filter.authors) : null,
    ids: filter.ids && filter.ids.length > 0 ? buildHexKeys(filter.ids) : null,
    tags: buildTagNeedles(filter),
  };
};

const hasHexKey = (keys: HexKeys, view: DataView, bytes: Uint8Array, offset: number): boolean => {
  const candidates = keys.get(view.getUint32(offset, true));
  if (!candidates) return false;
  for (const key of candidates) {
    let i = 4;
    while (i < 32 && key[i] == bytes[offset + i]) i++;
    if (i == 32) return true;
  }
  return false;
};

/**
 * Finds the events of a chunk whose header matches the filter, reading the shared buffer
 * in place. The headers used to come decoded from Redis, about 7 MB of JSON per chunk to
 * fetch and parse on every read, which alone used up the time a REQ is given.
 * Tag filters are checked on the raw tags too: decoding every event of the range to look
 * at its tags took longer than a REQ is given, so #p, #e and #t never got past a few weeks.
 *
 * @param chunk - SharedChunk object.
 * @param headerFilter - Kinds, authors, ids and tag values to match.
 * @param since - Oldest created_at to keep.
 * @param until - Newest created_at to keep.
 * @returns The offset and created_at of every match, in chunk order.
 */
const scanChunkHeaders = (
  chunk: SharedChunk,
  headerFilter: HeaderFilter,
  since: number,
  until: number
): HeaderMatches => {
  const offsets: number[] = [];
  const times: number[] = [];
  const view = new DataView(chunk.buffer);
  const bytes = new Uint8Array(chunk.buffer);
  const { kinds, authors, ids, tags } = headerFilter;
  const raw = tags ? Buffer.from(chunk.buffer) : null;

  for (let i = 0; i < chunk.indexMap.length; i++) {
    const offset = chunk.indexMap[i];
    const created_at = view.getInt32(offset, true);
    if (created_at < since || created_at > until) continue;
    if (kinds && !kinds.has(view.getInt32(offset + HEADER_KIND_OFFSET, true))) continue;
    if (authors && !hasHexKey(authors, view, bytes, offset + HEADER_PUBKEY_OFFSET)) continue;
    if (ids && !hasHexKey(ids, view, bytes, offset + HEADER_ID_OFFSET)) continue;
    if (tags && raw) {
      const tagsStart = offset + HEADER_SIZE + 4;
      const stored = raw.subarray(tagsStart, tagsStart + view.getUint32(offset + HEADER_SIZE, true));
      if (!tags.every(needles => needles.some(needle => stored.includes(needle)))) continue;
    }
    offsets.push(offset);
    times.push(created_at);
  }
  return { offsets, times };
};

/**
 * Scans recent chunks for events that match the filter criteria.
 * 
 * @param chunks - Array of SharedChunk objects.
 * @param filter - Filter object.
 * @param maxAgeSeconds - Maximum age of the chunks to scan.
 * @returns A promise that resolves to an array of events.
 */
const scanRecentChunks = async (
  chunks: SharedChunk[],
  filter: Filter,
  maxAgeSeconds: number,
  tenantid?: number
): Promise<MetadataEvent[]> => {
  if (!redisWorker) return [];

  const now = Math.floor(Date.now() / 1000);
  const since = now - maxAgeSeconds;

  const recentChunks = chunks.filter(chunk => chunk.timeRange.max >= since);
  const headerFilter = buildHeaderFilter(filter);

  const eventsArrays = await Promise.all(
    recentChunks.map(async (chunk) => {
      const view = new DataView(chunk.buffer);
      const candidates = scanChunkHeaders(chunk, headerFilter, since, Infinity);

      const decodedEvents = await Promise.all(
        candidates.offsets.map(async (offset) => {
          const { event } = await decodeEvent(chunk.buffer, view, offset);
          return event;
        })
      );

      let matched = decodedEvents.filter(event => matchFilter(filter, event));

      if (tenantid && matched.length > 0) {
        matched = matched.filter(e => e.tenantid === tenantid);
      }
      
      return matched;
    })
  );

  const events = eventsArrays.flat();
  events.sort((a, b) => b.created_at - a.created_at);
  return events;
};

/**
 * Processes a segment of shared memory chunks to retrieve events that match the filter criteria.
 * 
 * @param filter - Filter object.
 * @param chunks - Array of SharedChunk objects.
 * @param segmentSince - Start time of the segment.
 * @param segmentUntil - End time of the segment.
 * @param searchQuery - Search query string.
 * @param candidatesOf - Header matches of a chunk for this filter, scanned once per call.
 * 
 * @returns A promise that resolves to an array of events.
 */
const processSegment = async (
  filter: Filter, 
  chunks: SharedChunk[], 
  segmentSince: number, 
  segmentUntil: number,
  searchQuery: string | null,
  candidatesOf: (chunk: SharedChunk) => HeaderMatches,
  tenantid?: number
): Promise<{ event: MetadataEvent; score: number }[]> => {
  const segmentResults: { event: MetadataEvent; score: number }[] = [];

  const segmentChunks = chunks.filter(chunk => {
    return !(chunk.timeRange.max < segmentSince || chunk.timeRange.min > segmentUntil);
  });

  for (const chunk of segmentChunks) {
    const { offsets, times } = candidatesOf(chunk);
    if (offsets.length == 0) continue;
    const view = new DataView(chunk.buffer);

    const segmentOffsets = offsets.filter((_, i) => times[i] >= segmentSince && times[i] <= segmentUntil);

    const decodedEvents = await Promise.all(
      segmentOffsets.map((offset) => decodeEvent(chunk.buffer, view, offset))
    );

    for (const { event } of decodedEvents) {
      if (!matchFilter(filter, event)) continue;

      if (tenantid && event.tenantid !== tenantid) continue;

      let score = 0;
      if (searchQuery) {
        const parts = searchQuery.split(':');
        if (parts.length === 2) {
          const key = parts[0].trim();
          const value = parts[1].trim();
          if (event.metadata && event.metadata[key]) {
            const metaValue = event.metadata[key];
            if (Array.isArray(metaValue)) {
              if (!metaValue.some(val => val.toLowerCase() === value)) continue;
            } else if (typeof metaValue === 'string') {
              if (metaValue.toLowerCase() !== value) continue;
            } else {
              continue;
            }
          } else {
            continue;
          }
        } else {
          const contentLower = event.content.toLowerCase();
          const idx = contentLower.indexOf(searchQuery);
          if (idx === -1) continue;
          score = idx; // Lower index is better
        }
      }
      segmentResults.push({ event, score });
    }
  }
  return segmentResults;
}

/**
* Retrieves events from an array of shared memory chunks, applying NIP-50 search with extensions.
* For filters with a search query, events are scored and sorted by matching quality,
* and the limit is applied after sorting.
*
* @param filters - Array of filter objects to apply.
* @param maxLimit - Maximum number of events to return.
* @param chunks - Array of SharedChunk objects.
* @param isHeavy - Indicates whether the operation is heavy or not.
* @param redisConfig - Configuration to connect to Redis.
* @returns The events, whether matching events were left out by a limit (`more`) and whether
* memory was read to the end for every filter (`complete`), for the NIP-67 EOSE hint.
*/
const _getEvents = async (
  filters: Filter[], 
  maxLimit: number,
  chunks: SharedChunk[], 
  timeout: number 
): Promise<StoredEventsResult> => {

  // The pool starts workers on demand, so each one sets itself up on its first query.
  if (!redisWorker) await initWorker();
  if (!redisWorker) return { events: [], more: false, complete: false };

  let tenantId: number | undefined;
  const tenantFilterIndex = filters.findIndex((f: any) => (f as any).tenantid !== undefined);
  if (tenantFilterIndex !== -1) {
    tenantId = (filters[tenantFilterIndex] as any).tenantid;
    filters.splice(tenantFilterIndex, 1);
  }

  const finalResults: Event[] = [];
  const now = Math.floor(Date.now() / 1000);
  const startTimeMs = Date.now();
  const checkTimeout = () => Date.now() - startTimeMs > timeout;
  let incompleteResults = false;
  let more = false;
  let complete = true;
  for (const filter of filters) {
    if (checkTimeout()) {
      incompleteResults = true;
      complete = false;
      break;
    }

    const rawSearch = filter.search ? filter.search.trim() : "";
    const searchQuery = rawSearch.length >= 3 ? rawSearch.toLowerCase() : null;
    // Too short to search on: it used to answer as if the filter had no search at all.
    if (filter.search !== undefined && !searchQuery) continue;
    const until = filter.until !== undefined ? filter.until : now;
    const since = filter.since !== undefined ? filter.since : now - 86400 * 90; // 90 days
    const effectiveLimit = searchQuery ? Math.ceil(maxLimit * 1.5) : maxLimit;
    const filterLimit = Math.min(filter.limit? filter.limit: maxLimit, maxLimit);

    const filterHash = createFilterHash(filter);
    const cacheKey = tenantId !== undefined
      ? `filter:tenant:${tenantId}:${filterHash}`
      : `filter:${filterHash}`;
    const cachedEntryRaw = await redisWorker.get(cacheKey);
    const cachedEntry = cachedEntryRaw && cachedEntryRaw !== '[]' ? JSON.parse(cachedEntryRaw) : null;
    // The key rounds since and until to a bucket, so a cached scan answers this filter only
    // if it covered the whole range; its events are matched again (pagination with until got
    // events newer than until). A list cut at the cap may lack the oldest ones.
    const cachedResults: MetadataEvent[] | null = cachedEntry && cachedEntry.since !== undefined && cachedEntry.since <= since &&
      (filter.until === undefined || cachedEntry.until >= until)
      ? cachedEntry.data.filter((e: MetadataEvent) => matchFilter(filter, e))
      : null;
    const cacheUsable = cachedResults !== null && (cachedEntry.data.length < effectiveLimit || cachedResults.length >= filterLimit);

    if (cacheUsable && cachedResults) {
      const elapsed = Math.floor(Date.now() / 1000) - cachedEntry.timestamp;
      const freshEvents = await scanRecentChunks(chunks, filter, elapsed, tenantId);
      let cachedFiltered: MetadataEvent[];
      if (freshEvents.length > 0) {
        const freshestTime = freshEvents[0].created_at;
        cachedFiltered = cachedResults.filter((e: MetadataEvent) =>
          e.created_at <= freshestTime && !freshEvents.some((f: MetadataEvent) => f.id === e.id)
        );
      } else {
        cachedFiltered = cachedResults;
      }
      const combined = [...freshEvents, ...cachedFiltered].slice(0, effectiveLimit);
      if (freshEvents.length + cachedFiltered.length > filterLimit) more = true;
      // A cached list that reached the cap may have stopped before the end.
      else if (cachedEntry.data.length >= effectiveLimit) complete = false;
      finalResults.push(...combined.slice(0, filterLimit));
      continue;
    }

    const segmentDuration = 86400; // 1 day segments
    const segments = [];
    for (let t = until; t > since; t -= segmentDuration) {
      segments.push({
        segmentSince: Math.max(since, t - segmentDuration),
        segmentUntil: t
      });
    }

    // Each chunk spans more than one day segment: its headers are scanned once per filter.
    const headerFilter = buildHeaderFilter(filter);
    const chunkCandidates = new Map<SharedChunk, HeaderMatches>();
    const candidatesOf = (chunk: SharedChunk): HeaderMatches => {
      let matches = chunkCandidates.get(chunk);
      if (!matches) {
        matches = scanChunkHeaders(chunk, headerFilter, since, until);
        chunkCandidates.set(chunk, matches);
      }
      return matches;
    };

    let accumulatedResults: { event: MetadataEvent; score: number }[] = [];
    // No segments (since >= until) means nothing was read at all.
    let scannedAll = segments.length > 0;
    for (const [index, seg] of segments.entries()) {
      if (checkTimeout()) {
        incompleteResults = true;
        scannedAll = false;
        break;
      }
      const segResults = await processSegment(filter, chunks, seg.segmentSince, seg.segmentUntil, searchQuery, candidatesOf, tenantId);
      accumulatedResults = accumulatedResults.concat(segResults);
      if (accumulatedResults.length >= effectiveLimit) {
        if (index < segments.length - 1) scannedAll = false;
        break;
      }
    }

    // Counted by id: an event on a segment boundary is read twice.
    if (new Set(accumulatedResults.map(({ event }) => event.id)).size > filterLimit) more = true;
    else if (!scannedAll) complete = false;

    if (searchQuery) {
      accumulatedResults.sort((a, b) => a.score - b.score);
    } else {
      accumulatedResults.sort((a, b) => b.event.created_at - a.event.created_at);
    }
    const finalSegmentEvents = accumulatedResults
    .slice(0, effectiveLimit)
    .map(({ event }) => {
      const { metadata, tenantid, ...eventWithoutMetadata } = event;
      return eventWithoutMetadata;
    });

    finalResults.push(...finalSegmentEvents.slice(0, filterLimit));
    accumulatedResults = [];

    if (!incompleteResults) {
      const cacheEntry = {
        timestamp: Math.floor(Date.now() / 1000),
        since: since,
        until: until,
        data: finalSegmentEvents,
      };
      await redisWorker.set(cacheKey, JSON.stringify(cacheEntry), { EX: FILTER_RESULT_TTL });
    }
  }

  const unique = Array.from(new Map(finalResults.map(event => [event.id, event])).values());
  if (unique.length > maxLimit) more = true;
  return { events: unique.slice(0, maxLimit), more, complete: complete && !more };
};

const cleanRedis = async (): Promise<boolean> => {
  if (redisWorker !== null) {
    await redisWorker.delByPattern("filter:*");
    return true;
  }
   return false;
};

workerpool.worker({initWorker: initWorker, _getEvents: _getEvents, cleanRedis: cleanRedis});

export { _getEvents };