import fastq, { queueAsPromised } from "fastq";
import { Filter } from "nostr-tools";
import workerpool from "workerpool";
import path from "path";

import { logger } from "../logger.js";
import { CHUNK_SIZE, eventStore, MetadataEvent, PendingGetEventsTask, RelayJob, SharedChunk, StoredEventsResult } from "../../interfaces/relay.js";
import { deleteEvents, deletePendingRowsDB, getMemoryHorizon, getStoredEventIds, storeEvents } from "./database.js";
import { decodeChunk, dynamicTimeout, encodeChunk, getEventById, updateChunk } from "./utils.js";

// Workers
const relayWorkers = Number(getConfig(null, ["relay", "workers"]));
const workersDir = path.resolve('./dist/lib/relay/workers');
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import { _getEvents } from "./workers/getEvents.js";
import { getConfig, isModuleEnabled } from "../config/core.js";
import { registerGauge } from "../diagnostics.js";
  
const relayWorker = async (task: RelayJob): Promise<unknown> => {
  try {
    logger.debug(`RelayWorker - Processing task: ${task.fn.name}`);
    const result = await task.fn(...(task.args || []));
    return result;
  } catch (error) {
    logger.error("relayWorker - Error processing task", error);
    return error;}
}

function isHeavyFilter(filters: Filter[]): boolean {
  if (!filters || !Array.isArray(filters)) return false;

  return filters.some(filter => {
    if (filter.authors && filter.authors.length > 30) return true;
    if (filter.search && filter.search.includes(':')) return true;
    if (filter.search && filter.limit && filter.limit > 500) return true;
    if (
      filter.search &&
      (!filter.authors || filter.authors.length === 0) &&
      filter.limit &&
      filter.limit > 150
    )
      return true;

    const hasSpecificFilters =
      (filter.authors && filter.authors.length > 0) ||
      (filter.ids && filter.ids.length > 0) ||
      (filter.limit && filter.limit < 5);

    if (!hasSpecificFilters && (!filter.kinds || filter.kinds.length > 10)) return true;

    if (!hasSpecificFilters) {
      const timeRange =
        (filter.until || Math.floor(Date.now() / 1000)) - (filter.since || 0);
      if (timeRange > 2592000) return true;
    }

    return false;
  });
}

const enqueueRelayTask = async <T>(task: RelayJob): Promise<{enqueued: boolean; result: T | null;}> => {
  try {
    const queueLength = getRelayQueueLength();
      const result = await relayQueue.push(task);
      logger.debug(`enqueueRelayTask - Task added to relay queue: ${task.fn.name}, queue length: ${queueLength}`);
      return { enqueued: true, result };
  } catch (error) {
      logger.error("enqueueRelayTask - Error processing task in relay queue", error);
      return { enqueued: false, result: null };
  }
};

const getRelayQueueLength = (): number => {
  return relayQueue.length();
};

const getRelayLightWorkerLength = (): number => {
  return lightGetEventsPool.stats().pendingTasks;
}

const getRelayHeavyWorkerLength = (): number => {
  return heavyGetEventsPool.stats().pendingTasks;
}

const relayQueue: queueAsPromised<RelayJob> = fastq.promise(relayWorker, Math.ceil(relayWorkers));

const CHUNK_BATCH = 100;

// sharedDBChunks is sorted newest first: the first chunk whose min is not above ts is
// the only one that can hold it. The search assumed ascending order and never found
// one, so every late event opened a new chunk in the middle of the array.
const findChunkFor = (ts: number, chunks: SharedChunk[]): SharedChunk | undefined => {
  let lo = 0, hi = chunks.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (chunks[mid].timeRange.min > ts) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const candidate = chunks[lo];
  return candidate && ts <= candidate.timeRange.max ? candidate : undefined;
};

// Events the DB didn't take. They stay served from memory and are written again on the
// next rounds; the client already got OK true for them.
const MAX_STORE_ATTEMPTS = 20;
const unsaved: Map<string, { event: MetadataEvent, attempts: number, archived: boolean }> = new Map();

const keepUnsaved = async (events: MetadataEvent[], inserted: number, archived = false): Promise<void> => {
  const storable = events.filter(e => !(e.kind >= 20000 && e.kind < 30000));
  if (storable.length === 0 || inserted >= storable.length) {
    storable.forEach(e => unsaved.delete(e.id));
    return;
  }
  const stored = await getStoredEventIds(storable.map(e => e.id));
  for (const ev of storable) {
    if (stored.has(ev.id)) {
      unsaved.delete(ev.id);
      continue;
    }
    const previous = unsaved.get(ev.id);
    const attempts = (previous?.attempts ?? 0) + 1;
    if (attempts > MAX_STORE_ATTEMPTS) {
      unsaved.delete(ev.id);
      logger.error(`persistEvents - Event ${ev.id} not stored after ${MAX_STORE_ATTEMPTS} attempts, dropped`);
      continue;
    }
    unsaved.set(ev.id, { event: ev, attempts, archived: archived || previous?.archived == true });
  }
  if (unsaved.size > 0) logger.warn(`persistEvents - ${unsaved.size} events waiting to be stored again`);
};

const retryUnsaved = async (): Promise<void> => {
  if (unsaved.size === 0) return;
  const events: MetadataEvent[] = [];
  for (const [id, entry] of unsaved) {
    // Deleted from memory meanwhile (NIP-09/62/40): nothing left to store.
    if (!entry.archived && !eventStore.eventIndex.has(id)) {
      unsaved.delete(id);
      continue;
    }
    events.push(entry.event);
  }
  for (let i = 0; i < events.length; i += 1000) {
    const batch = events.slice(i, i + 1000);
    await keepUnsaved(batch, await storeEvents(batch));
  }
};

/**
 * Persist events to the database and update shared memory chunks.
 * New events are assigned to an existing chunk based on their created_at.
 * For the newest chunk (index 0), events with a timestamp greater than the current max
 * are also assigned there, causing the chunk's max range to update.
 * Events that don't match any chunk are used to create new chunk(s) of size CHUNK_SIZE.
 */
const persistEvents = async () => {
  if (
    !isModuleEnabled("relay", "") ||
    !eventStore ||
    !eventStore.pending ||
    !eventStore.relayEventsLoaded
  ) {
    return;
  }

  await retryUnsaved();
  if (eventStore.pending.size === 0) return;

  const events = Array.from(eventStore.pending.values()) as MetadataEvent[];
  const inserted = await storeEvents(events);
  await keepUnsaved(events, inserted);
  // No active chunk when memory holds no events yet (empty relay, or nothing newer than the
  // horizon): everything then goes to `unassigned`, which creates the chunks (#53).
  const newest = eventStore.sharedDBChunks.find(c => c.isActive);
  const chunkToEvents = new Map<SharedChunk, MetadataEvent[]>();
  const unassigned: MetadataEvent[] = [];

  for (let i = 0; i < events.length; i += CHUNK_BATCH) {
    const batch = events.slice(i, i + CHUNK_BATCH);
    for (const ev of batch) {
      const entry = eventStore.eventIndex.get(ev.id);
      if (entry) entry.processed = true;
      eventStore.pending.delete(ev.id);

      const chunks = eventStore.sharedDBChunks;
      let chunk = findChunkFor(ev.created_at, chunks);
      if (!chunk && newest && ev.created_at >= newest.timeRange.min && newest.indexMap.length < CHUNK_SIZE) {
        chunk = newest;
        newest.timeRange.max = Math.max(newest.timeRange.max, ev.created_at);
      }
      // Older than the newest chunk but in no chunk's range: it goes to the chunk just
      // below the gap (or the oldest one), so chunks never overlap and new ones only
      // ever open at the top.
      if (!chunk && newest && chunks.length > 0 && ev.created_at < chunks[0].timeRange.min) {
        chunk = chunks.find(c => c.timeRange.max < ev.created_at) ?? chunks[chunks.length - 1];
        chunk.timeRange.max = Math.max(chunk.timeRange.max, ev.created_at);
        chunk.timeRange.min = Math.min(chunk.timeRange.min, ev.created_at);
      }
      if (chunk) {
        const arr = chunkToEvents.get(chunk) || [];
        arr.push(ev);
        chunkToEvents.set(chunk, arr);
      } else {
        unassigned.push(ev);
      }
    }
    await new Promise(r => setImmediate(r));
  }

  for (const [chunk, evs] of chunkToEvents.entries()) {
    // updateChunk says where each event ended up: the chunk isn't decoded again for it,
    // and positions change in the same turn as the chunk.
    const order: string[] = [];
    const updated = await updateChunk(chunk, evs, "add", order);
    const idx = eventStore.sharedDBChunks.findIndex(c => c === chunk);
    if (idx !== -1) {
      eventStore.sharedDBChunks[idx] = updated;
      order.forEach((id, pos) => {
        const e = eventStore.eventIndex.get(id);
        if (e) {
          e.chunkIndex = idx;
          e.position = pos;
          e.processed = true;
        }
      });
    }
  }

  if (unassigned.length > 0) {
    await new Promise(r => setImmediate(r));

    unassigned.sort((a, b) => b.created_at - a.created_at);

    const currentActive = eventStore.sharedDBChunks.find(c => c.isActive);
    if (currentActive) currentActive.isActive = false;

    // Pending events were compressed by handleEvent already.
    const newChunk = await encodeChunk(unassigned, true, false);
    newChunk.isActive = true;
    newChunk.id = crypto.randomUUID();

    let insertAt = 0;
    while (
      insertAt < eventStore.sharedDBChunks.length &&
      eventStore.sharedDBChunks[insertAt].timeRange.max > newChunk.timeRange.max
    ) {
      insertAt++;
    }

    eventStore.sharedDBChunks.splice(insertAt, 0, newChunk);

    // Every chunk from insertAt on moved one place: their events have to follow, or
    // getEventById reads the wrong chunk and evictOldChunks never frees them.
    if (insertAt < eventStore.sharedDBChunks.length - 1) {
      for (const entry of eventStore.eventIndex.values()) {
        if (entry.chunkIndex >= insertAt) entry.chunkIndex++;
      }
    }

    unassigned.forEach((ev, pos) => {
      const e = eventStore.eventIndex.get(ev.id);
      if (e) {
        e.chunkIndex = insertAt; 
        e.position   = pos;      
        e.processed  = true;
      }
    });

  }

  if (inserted !== events.length) {
    logger.debug(
      `persistEvents – ${inserted} inserted, ${events.length - inserted} duplicates`
    );
  }

};

/**
 * Unpersist events from the memoryDB
 * - NIP-09 or NIP-62 deletion
 * - NIP-40 inactivation
 */
const unpersistEvents = async () => {

  if (!isModuleEnabled("relay", "")) return;
  if (!eventStore || !eventStore.pendingDelete || !eventStore.relayEventsLoaded) return;

  const now = Math.floor(Date.now() / 1000);
  const eventsToProcess: { event: MetadataEvent, isExpirable: boolean }[] = [];

  // NIP-09 or NIP-62 events
  for (const event of eventStore.pendingDelete.values()) {
    eventsToProcess.push({ event, isExpirable: false });
  }

  // NIP-40 inactivation events
  for (const id of eventStore.globalExpirable) {
    const indexEntry = eventStore.eventIndex.get(id);
    if (indexEntry?.expiration !== undefined && indexEntry.expiration < now) {
      const event = await getEventById(id, eventStore);
      if (event) {
        eventsToProcess.push({ event, isExpirable: true });
      }
    }
  }

  // Delete events from the database and eventStore
  for (const { event, isExpirable } of eventsToProcess) {
    const success = await deleteEvents(event, !isExpirable, isExpirable ? "event expired (NIP-40)" : "");
    if (!success) {
      // Already cleaned up via another path; the in-memory store has been
      // dropped inside deleteEvents() so we won't re-enter this branch.
      logger.debug(`relayController - Interval - Event ${event.id} already gone`);
    }
  }

  if (eventsToProcess.length === 0) return;

  // A loop, not Math.min(...): spreading 120k+ values throws RangeError, and then the
  // chunks kept serving events already deleted from the DB.
  let minCreatedAt = Infinity;
  let maxCreatedAt = -Infinity;
  const idsToRemove = new Set<string>();
  for (const { event } of eventsToProcess) {
    if (event.created_at < minCreatedAt) minCreatedAt = event.created_at;
    if (event.created_at > maxCreatedAt) maxCreatedAt = event.created_at;
    idsToRemove.add(event.id);
  }

  // Delete events from the shared memory chunks
  for (const [idx, chunk] of eventStore.sharedDBChunks.entries()) {
    await new Promise(resolve => setImmediate(resolve));
    if (chunk.timeRange.max < minCreatedAt || chunk.timeRange.min > maxCreatedAt) continue;
    const eventsInChunk = await decodeChunk(chunk, true);
    const eventsToRemove = eventsInChunk.filter(e => idsToRemove.has(e.id));
    if (eventsToRemove.length > 0) {
      const order: string[] = [];
      const updatedChunk = await updateChunk(chunk, eventsToRemove, "remove", order);
      eventStore.sharedDBChunks[idx] = updatedChunk;
      // The events after a removed one moved up: without this getEventById missed them,
      // and a later kind 5 for one of them found nothing to delete.
      order.forEach((id, pos) => {
        const entry = eventStore.eventIndex.get(id);
        if (entry && entry.chunkIndex === idx) entry.position = pos;
      });
    }
  }
};

/**
 * Stores the accepted events older than the memory horizon. They never enter memory, so
 * they only need the DB insert, batched here instead of one by one in handleEvent.
 */
const persistArchivedEvents = async () => {
  if (!isModuleEnabled("relay", "") || eventStore.pendingArchive.size === 0) return;
  const events = Array.from(eventStore.pendingArchive.values());
  for (let i = 0; i < events.length; i += 1000) {
    const batch = events.slice(i, i + 1000);
    batch.forEach(e => eventStore.pendingArchive.delete(e.id));
    await keepUnsaved(batch, await storeEvents(batch), true);
    await new Promise(r => setImmediate(r));
  }
};

/**
 * Moves the memory horizon forward and drops the chunks left entirely below it, so memory
 * holds relay.memoryDays of events however long the process runs. Chunks are sorted newest
 * first, so dropping from the tail doesn't change the chunkIndex of the rest.
 */
const evictOldChunks = async () => {
  if (!eventStore.memoryHorizon) return;
  const horizon = getMemoryHorizon();
  if (horizon <= eventStore.memoryHorizon) return;
  eventStore.memoryHorizon = horizon;

  let dropped = 0;
  let droppedEvents = 0;
  while (eventStore.sharedDBChunks.length > 1) {
    const idx = eventStore.sharedDBChunks.length - 1;
    const chunk = eventStore.sharedDBChunks[idx];
    if (chunk.isActive || chunk.timeRange.max >= horizon) break;
    const events = await decodeChunk(chunk, true);
    eventStore.sharedDBChunks.pop();
    for (const ev of events) {
      const entry = eventStore.eventIndex.get(ev.id);
      if (!entry || entry.chunkIndex !== idx) continue;
      eventStore.eventIndex.delete(ev.id);
      eventStore.globalIds.delete(ev.id);
      eventStore.globalExpirable.delete(ev.id);
      droppedEvents++;
    }
    dropped++;
    await new Promise(r => setImmediate(r));
  }
  if (dropped > 0) logger.info(`evictOldChunks - Dropped ${dropped} chunks (${droppedEvents} events) older than ${horizon}`);
};

// interval to persist and unpersist events
let manageEventsRunning = false;
let manageEventsPostponed = 0;
const MAX_POSTPONED_FLUSHES = 5;
const manageEvents = async () => {

  if (!eventStore || !isModuleEnabled("relay", "") || !eventStore.relayEventsLoaded) {
    setTimeout(manageEvents, 1 * 60 * 1000); 
    return;
  }

  // Busy workers postpone the flush, at most a few minutes: under steady REQ load it
  // never ran, and pending grew in RAM with nothing written to the DB.
  const workersBusy = getRelayHeavyWorkerLength() > 0 || getRelayLightWorkerLength() > 0;
  if (workersBusy && manageEventsPostponed < MAX_POSTPONED_FLUSHES && eventStore.pending.size < CHUNK_SIZE) {
    manageEventsPostponed++;
    setTimeout(manageEvents, 1 * 60 * 1000); 
    return;
  }
  manageEventsPostponed = 0;

  if (manageEventsRunning) {
    setTimeout(manageEvents, 1 * 60 * 1000); 
    return;
  }

  manageEventsRunning = true;
  await enqueueRelayTask({ fn: async () => {
      await persistEvents();
      await persistArchivedEvents();
      await unpersistEvents();
      await evictOldChunks();
      // await updateEventsMetadata();
  }});
  manageEventsRunning = false;
  setTimeout(manageEvents, 1 * 60 * 1000); // 1 minute
};

manageEvents();

/**
 * Writes what is still in RAM before the process ends: accepted events already got their OK.
 * @returns The number of events left without storing.
 */
const drainRelay = async (): Promise<number> => {
  if (!isModuleEnabled("relay", "") || !eventStore) return 0;
  while (manageEventsRunning) await new Promise(resolve => setTimeout(resolve, 50));
  manageEventsRunning = true;
  if (eventStore.relayEventsLoaded) {
    await persistEvents();
  } else if (eventStore.pending.size > 0) {
    const events = Array.from(eventStore.pending.values()) as MetadataEvent[];
    events.forEach(event => eventStore.pending.delete(event.id));
    await keepUnsaved(events, await storeEvents(events), true);
  }
  await persistArchivedEvents();
  // unpersistEvents waits for the load: without this, what was deleted meanwhile came back.
  if (!eventStore.relayEventsLoaded && eventStore.pendingDelete.size > 0) await deletePendingRowsDB();
  await unpersistEvents();
  await retryUnsaved();
  return unsaved.size + eventStore.pending.size;
};

// Workers
let lightGetEventsPool = workerpool.pool(
  path.join(workersDir, 'getEvents.js'),
  { maxWorkers: Math.ceil(relayWorkers * 0.25) }
);

let heavyGetEventsPool = workerpool.pool(
  path.join(workersDir, 'getEvents.js'),
  { maxWorkers: Math.ceil(relayWorkers * 0.75) }
);
(async () => {
  await lightGetEventsPool.exec("initWorker", []);
  await heavyGetEventsPool.exec("initWorker", []);
})();

const pendingLightTasks: Map<string, PendingGetEventsTask> = new Map();
const pendingHeavyTasks: Map<string, PendingGetEventsTask> = new Map();

const getPendingLightTasks = (): PendingGetEventsTask[] => {
  return Array.from(pendingLightTasks.values());
}

const getPendingHeavyTasks = (): PendingGetEventsTask[] => {
  return Array.from(pendingHeavyTasks.values());
}

let workersRecycling = false;
const getEvents = async (filters: any, maxLimit: number, chunks: SharedChunk[]): Promise<StoredEventsResult> => {
  const isHeavy = isHeavyFilter(filters);
  const taskId = Math.random().toString(36).substring(7);

  try {

    if (workersRecycling) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      return getEvents(filters, maxLimit, chunks);
    }

    const taskData: PendingGetEventsTask = {
      id: taskId,
      filters,
      enqueuedAt: Date.now()
    };

    isHeavy ? pendingHeavyTasks.set(taskId, taskData) : pendingLightTasks.set(taskId, taskData);

    const getEventsWorker = isHeavy ? heavyGetEventsPool : lightGetEventsPool

    const result: StoredEventsResult = await getEventsWorker.exec("_getEvents", [
      JSON.parse(JSON.stringify(filters)),
      maxLimit,
      chunks,
      dynamicTimeout(filters, isHeavy, getRelayLightWorkerLength(), getRelayHeavyWorkerLength())
    ]);
    return result;
    
  } catch (error) {
    logger.error(`getEventsWorker - Error: ${error instanceof Error ? error.message : String(error)}`);
    return { events: [], more: false, complete: false };
  } finally {
    isHeavy ? pendingHeavyTasks.delete(taskId) : pendingLightTasks.delete(taskId);
  }
};

/**
 * Recicle workers
 * This function is called every 10 minutes to recicle workers
 * It stops all workers and creates new ones flushing old cache.
 */
const recicleWorkers = async () => {

  if (getRelayHeavyWorkerLength() > 0 || getRelayLightWorkerLength() > 0) {
    return;
  }

  try{
    workersRecycling = true;

    await Promise.all([
      lightGetEventsPool.exec("cleanRedis", []),
      heavyGetEventsPool.exec("cleanRedis", [])
    ]);

    await Promise.all([
      lightGetEventsPool.terminate(false),
      heavyGetEventsPool.terminate(false)
    ]);

    lightGetEventsPool = workerpool.pool(
      path.join(workersDir, 'getEvents.js'),
      { maxWorkers: Math.ceil(relayWorkers * 0.25) }
    );

    heavyGetEventsPool = workerpool.pool(
      path.join(workersDir, 'getEvents.js'),
      { maxWorkers: Math.ceil(relayWorkers * 0.75) }
    );

  }catch(error){
    logger.error(`recicleWorkers - Error: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    workersRecycling = false;
  }

};

// Recicle workers
setInterval(async () => {
  recicleWorkers();
}, 5 * 60 * 1000); // 5 minutes

// Sizes logged by lib/diagnostics.ts, to see what grows.
registerGauge("relay.tasksLight", () => pendingLightTasks.size);
registerGauge("relay.tasksHeavy", () => pendingHeavyTasks.size);

export { drainRelay, getRelayQueueLength, enqueueRelayTask, relayWorkers, getEvents, getRelayLightWorkerLength, getRelayHeavyWorkerLength, getPendingLightTasks, getPendingHeavyTasks };  
