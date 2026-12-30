import { Event, Filter, matchFilters } from "nostr-tools";
import WebSocket from "ws";
import { logger } from "../logger.js";
import { isSignatureValid } from "./core.js";

// Reads many events from a few other relays, one question at a time to each. One that fails
// twice is left alone until somebody opens them again.

const OPEN_MS = 8000;
const ANSWER_MS = 20000;
const MOST_FAILED = 2;
const MAX_BYTES = 32 * 1024 * 1024;
const PAUSE_MS = 100;
// Checking a signature takes the thread: a break after this many.
const CHECKED_AT_ONCE = 50;

const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

interface OtherRelays {
	/** What all of them have for these filters, once each and with the signature checked. */
	ask: (filters: Filter[]) => Promise<Event[]>;
	/** How many still answer. */
	alive: () => number;
	close: () => void;
}

const openSocket = (url: string): Promise<WebSocket> => new Promise((resolve, reject) => {
	const socket = new WebSocket(url, { handshakeTimeout: OPEN_MS, maxPayload: MAX_BYTES });
	socket.once("open", () => resolve(socket));
	socket.on("error", reject);
});

const askOne = (socket: WebSocket, id: string, filters: Filter[]): Promise<Event[]> => new Promise((resolve, reject) => {
	const events: Event[] = [];
	const end = (problem?: string): void => {
		clearTimeout(timer);
		socket.off("message", read);
		socket.off("close", closed);
		if (problem != undefined) reject(new Error(problem)); else resolve(events);
	};
	const closed = (): void => end("it closed the connection");
	const read = (data: WebSocket.RawData): void => {
		let message: unknown;
		try { message = JSON.parse(data.toString()); } catch { return; }
		if (!Array.isArray(message) || message[1] !== id) return;
		if (message[0] == "EVENT") events.push(message[2]);
		if (message[0] == "CLOSED") end(String(message[2]));
		if (message[0] == "EOSE") {
			socket.send(JSON.stringify(["CLOSE", id]));
			end();
		}
	};
	const timer = setTimeout(() => end("no answer"), ANSWER_MS);
	socket.on("message", read);
	socket.once("close", closed);
	socket.send(JSON.stringify(["REQ", id, ...filters]));
});

const openRelays = (urls: string[]): OtherRelays => {
	const relays = urls.map(url => ({ url, socket: null as WebSocket | null, failed: 0 }));
	const isAlive = (relay: { failed: number }): boolean => relay.failed < MOST_FAILED;
	let asked = 0;

	const ask = async (filters: Filter[]): Promise<Event[]> => {
		const id = `look${++asked}`;
		const answers = await Promise.all(relays.map(async relay => {
			while (isAlive(relay)) {
				try {
					if (relay.socket?.readyState != WebSocket.OPEN) relay.socket = await openSocket(relay.url);
					const events = await askOne(relay.socket, id, filters);
					relay.failed = 0;
					return events;
				} catch (error) {
					relay.socket?.terminate();
					relay.socket = null;
					if (++relay.failed == MOST_FAILED) logger.warn(`otherRelays - ${relay.url} is left out: ${error instanceof Error ? error.message : error}`);
					else await wait(PAUSE_MS * 20);
				}
			}
			return [];
		}));
		const good = new Map<string, Event>();
		let checked = 0;
		for (const event of answers.flat()) {
			if (typeof event?.id != "string" || good.has(event.id)) continue;
			if (++checked % CHECKED_AT_ONCE == 0) await new Promise(resolve => setImmediate(resolve));
			try {
				if (matchFilters(filters, event) && isSignatureValid(event)) good.set(event.id, event);
			} catch { /* not an event */ }
		}
		await wait(PAUSE_MS);
		return [...good.values()];
	};

	return { ask, alive: () => relays.filter(isAlive).length, close: () => relays.forEach(relay => relay.socket?.terminate()) };
};

export { openRelays };
export type { OtherRelays };
