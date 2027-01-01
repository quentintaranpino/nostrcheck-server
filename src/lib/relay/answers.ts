import { Event, Filter, matchFilter } from "nostr-tools";

// What a bunker answers (NIP-46) isn't stored, and who waits for it may be a page asleep behind
// the app that signs. It is kept in memory for some minutes, for who comes back to ask for it.
const ANSWER_KIND = 24133;
const ANSWER_MEMORY_MS = 5 * 60 * 1000;
const ANSWER_MAX_BYTES = 16 * 1024 * 1024;
const ANSWERS_PER_REQ = 50;

const answers = new Map<string, { event: Event, time: number, bytes: number }>();
let bytesKept = 0;

const forget = (key: string): void => {
  bytesKept -= answers.get(key)?.bytes ?? 0;
  answers.delete(key);
};

/**
 * Keeps one, if it is of a bunker. The oldest go first.
 * @param key - Its id, with the relay it came to when it is an isolated one.
 */
const keepAnswer = (key: string, event: Event, now: number = Date.now()): void => {
  for (const [old, { time }] of answers) {
    if (now - time < ANSWER_MEMORY_MS && bytesKept < ANSWER_MAX_BYTES) break;
    forget(old);
  }
  if (event.kind !== ANSWER_KIND || answers.has(key)) return;
  const bytes = event.content.length + 1000;
  answers.set(key, { event, time: now, bytes });
  bytesKept += bytes;
};

/** The ones a REQ asks for, the oldest first. Only for who says who they are for. */
const keptAnswers = (filters: Filter[], now: number = Date.now()): Event[] => {
  const asked = filters.filter(filter => filter.limit !== 0 && filter.kinds?.includes(ANSWER_KIND) && filter["#p"]?.length);
  if (asked.length === 0) return [];
  const found = new Map<string, Event>();
  for (const { event, time } of answers.values()) {
    if (now - time < ANSWER_MEMORY_MS && asked.some(filter => matchFilter(filter, event))) found.set(event.id, event);
  }
  return [...found.values()].slice(-ANSWERS_PER_REQ);
};

export { keepAnswer, keptAnswers };
