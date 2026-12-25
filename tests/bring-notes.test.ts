import { afterEach, describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { Event } from "nostr-tools";
import { importBatch, ownEventPages, parseBatch, restoreSigned } from "../src/lib/relay/history.js";
import { createSender, fileEvents, postNotes, readHistory } from "../src/client/lib/bring-notes.js";

const sk = generateSecretKey();
const me = getPublicKey(sk);
const at = Math.floor(Date.now() / 1000) - 100000;
const event = (when: number, kind = 1, tags: string[][] = [], content = `note ${when}`): Event => {
	const { id, pubkey, created_at, sig } = finalizeEvent({ kind, created_at: when, tags, content }, sk);
	return { id, pubkey, created_at, kind, tags, content, sig };
};
// Paging doesn't look at signatures, and signing hundreds is slow.
let made = 0;
const fake = (when: number, kind = 1, tags: string[][] = []): Event => ({ id: (++made).toString(16).padStart(64, "0"), pubkey: me, created_at: when, kind, tags, content: "x", sig: "0".repeat(128) });
const newestFirst = (list: Event[]) => [...list].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1));
const go = () => new AbortController().signal;

describe("download pages", () => {
	const all = async (stored: Event[], hidden: (e: Event) => boolean = () => false, waiting: Event[] = [], size = 10) => {
		const reads: number[] = [];
		const out: Event[] = [];
		for await (const page of ownEventPages(async (until, limit) => {
			reads.push(limit);
			const found = newestFirst(stored).filter(e => e.created_at <= until);
			return { events: found.slice(0, limit), more: found.length > limit };
		}, hidden, waiting, size)) out.push(...page);
		return { out, reads };
	};

	it("gives every event once, newest first, whatever shares a second", async () => {
		const stored = [...Array.from({ length: 95 }, (_, i) => fake(at + Math.floor(i / 4))), ...Array.from({ length: 35 }, () => fake(at + 5))];
		const { out, reads } = await all(stored);
		expect(out.length).toBe(130);
		expect(new Set(out.map(e => e.id)).size).toBe(130);
		expect(out.map(e => e.created_at)).toEqual(newestFirst(stored).map(e => e.created_at));
		expect(Math.max(...reads)).toBeLessThanOrEqual(160);
	});
	it("puts in their place the ones not stored yet, once", async () => {
		const stored = Array.from({ length: 25 }, (_, i) => fake(at + i * 2));
		const waiting = [fake(at + 100), fake(at + 21), stored[3], fake(at - 5)];
		const { out } = await all(stored, undefined, waiting);
		expect(out.length).toBe(28);
		expect(out.map(e => e.created_at)).toEqual(out.map(e => e.created_at).sort((a, b) => b - a));
	});
	it("leaves out removed events and old versions", async () => {
		const profiles = [fake(at + 1, 0), fake(at + 2, 0)];
		const articles = [fake(at + 3, 30023, [["d", "a"]]), fake(at + 4, 30023, [["d", "a"]]), fake(at + 5, 30023, [["d", "b"]])];
		const gone = fake(at + 6);
		const { out } = await all([...profiles, ...articles, gone], e => e.id == gone.id);
		expect(out.map(e => e.id)).toEqual([articles[2].id, articles[1].id, profiles[1].id]);
	});
	it("fails instead of ending early when a page can't be read", async () => {
		let reads = 0;
		const pages = ownEventPages(async () => { if (++reads > 1) throw new Error("out of time"); return { events: [fake(at)], more: true }; }, () => false);
		await expect((async () => { for await (const _ of pages) { /* read it */ } })()).rejects.toThrow("out of time");
	});
	it("gives back what was signed, also a tag the database pads", () => {
		const signed = event(at, 1, [["-"], ["t", "x"]]);
		expect(restoreSigned({ ...signed, tags: [["-", ""], ["t", "x"]], tenantid: 1 } as Event)).toEqual(signed);
		expect(restoreSigned({ ...signed, content: "other" })).toBeNull();
	});
});

describe("import batch", () => {
	const none = async () => new Set<string>();
	const taker = (answer: (e: Event) => { accepted: boolean, message: string } = () => ({ accepted: true, message: "" })) => {
		const taken: Event[] = [];
		return { taken, take: async (e: Event) => { taken.push(e); return answer(e); } };
	};

	it("reads lines and lists, and has a cap", () => {
		expect(parseBatch('{"a":1}\r\n\nnot json\n{"a":2}\n')).toEqual([{ a: 1 }, null, { a: 2 }]);
		expect(parseBatch('[{"a":1}]')).toEqual([{ a: 1 }]);
		expect(parseBatch("[broken")).toEqual([null]);
		expect(parseBatch("{}\n".repeat(500))?.length).toBe(500);
		expect(parseBatch("{}\n".repeat(501))).toBeNull();
		expect(parseBatch(JSON.stringify(Array(501).fill({})))).toBeNull();
		expect(parseBatch("")).toEqual([]);
	});
	it("hands the relay only the person's own events, clean, deletions first", async () => {
		const other = finalizeEvent({ kind: 1, created_at: at, tags: [], content: "" }, generateSecretKey());
		const [old, recent, deletion] = [event(at), event(at + 10), event(at + 5, 5, [["e", "0".repeat(64)]])];
		const { taken, take } = taker();
		const result = await importBatch([old, { ...recent, tenantid: 9 }, deletion, old, other, null, { id: "x" }, event(at, 22242), event(at, 62, [["relay", "ALL_RELAYS"]])], me, none, take, 256000);
		expect(taken.map(e => e.id)).toEqual([deletion.id, recent.id, old.id]);
		expect(taken[1]).not.toHaveProperty("tenantid");
		expect([result.stored, result.already, result.later]).toEqual([3, 1, []]);
		expect(Object.fromEntries(result.refused.map(r => [r.reason, r.count]))).toEqual({ "They are not Nostr events": 2, "Signed by another key": 1, "Of a kind that is never stored": 1, "Requests to erase everything are not imported": 1 });
	});
	it("doesn't ask the relay for what is here", async () => {
		const [a, b] = [event(at), event(at + 1)];
		const { taken, take } = taker();
		const result = await importBatch([a, b], me, async ids => new Set(ids.filter(id => id == a.id)), take, 256000);
		expect([taken.length, result.stored, result.already]).toEqual([1, 1, 1]);
	});
	it("tells refusals from a relay that is busy", async () => {
		const messages = ["invalid: Event timestamp is not valid", "invalid: Event signature is not valid", "duplicate: already have this event", "error: could not store the event, try again later", "rate-limited: too many old events, try again later", ""];
		const events = messages.map((_, i) => event(at + 10 - i));
		const { taken, take } = taker(e => { const message = messages[events.findIndex(x => x.id == e.id)]; return { accepted: message == "" || message.startsWith("duplicate"), message }; });
		const result = await importBatch(events, me, none, take, 256000);
		expect(result.refused.map(r => r.reason).sort()).toEqual(["Older than this relay keeps", "Their signature is not valid"]);
		// The full one stops the batch: the ones after it aren't tried.
		expect(taken.length).toBe(5);
		expect(result.later).toEqual([events[3].id, events[4].id, events[5].id]);
		expect([result.already, result.wait > 0]).toEqual([1, true]);
	});
	it("refuses what doesn't fit and gives back what there was no time for", async () => {
		const { taken, take } = taker();
		expect((await importBatch([event(at, 1, [], "x".repeat(2000))], me, none, take, 1000)).refused).toEqual([{ reason: "Too big for this relay", count: 1 }]);
		const late = await importBatch([event(at), event(at + 1)], me, none, take, 256000, -1);
		expect([late.later.length, late.wait, taken.length]).toEqual([2, 0, 0]);
	});
});

describe("reading a relay", () => {
	afterEach(() => { vi.unstubAllGlobals(); });
	const relay = (held: Event[], behaviour: { cap?: number, lose?: number, down?: boolean, closed?: string, deaf?: boolean } = {}) => {
		const asked: any[] = [];
		vi.stubGlobal("WebSocket", class {
			onmessage?: (e: object) => void; onclose?: () => void; onerror?: () => void; readyState = 0;
			addEventListener(_type: string, fn: () => void) { setTimeout(() => { if (behaviour.down) this.onerror?.(); else { this.readyState = 1; fn(); } }); }
			send(text: string) {
				const [type, sub, filter] = JSON.parse(text);
				if (type != "REQ") return;
				asked.push(filter);
				const reply = (...data: unknown[]) => this.onmessage?.({ data: JSON.stringify(data) });
				if (behaviour.closed) { reply("CLOSED", sub, behaviour.closed); return; }
				if (behaviour.lose && asked.length == behaviour.lose) { this.close(); return; }
				const until = behaviour.deaf ? Infinity : filter.until ?? Infinity;
				for (const e of newestFirst(held).filter(e => e.created_at <= until).slice(0, Math.min(filter.limit, behaviour.cap ?? 500))) reply("EVENT", sub, e);
				reply("EOSE", sub);
			}
			close() { this.readyState = 3; setTimeout(() => this.onclose?.()); }
		});
		return asked;
	};
	const read = async () => {
		const found: string[] = [];
		const end = await readHistory("wss://x", me, async events => { found.push(...events.map(e => e.id)); }, go(), 0);
		// Nothing twice.
		expect(new Set(found).size).toBe(found.length);
		return { found: found.length, end };
	};

	it("goes page by page to the end, whatever the relay caps", async () => {
		const held = [...Array.from({ length: 70 }, (_, i) => fake(at + Math.floor(i / 3))), { ...fake(at), pubkey: "f".repeat(64) }];
		relay(held, { cap: 10 });
		expect(await read()).toEqual({ found: 70, end: "done" });
	});
	it("goes on where it was after losing the connection", async () => {
		const asked = relay(Array.from({ length: 50 }, (_, i) => fake(at + i)), { cap: 20, lose: 3 });
		expect(await read()).toEqual({ found: 50, end: "done" });
		expect(asked[3].until).toBe(asked[2].until);
	});
	it("says why there is nothing, and doesn't go round for ever", async () => {
		relay([], { down: true });
		expect((await read()).end).toBe("down");
		relay([], { closed: "auth-required: members only" });
		expect((await read()).end).toBe("refused");
		relay(Array.from({ length: 30 }, (_, i) => fake(at + i)), { cap: 10, deaf: true });
		expect((await read()).end).toBe("done");
	});
});

describe("sending", () => {
	afterEach(() => { vi.unstubAllGlobals(); });

	it("sends each event once, in batches, and again what the relay left for later", async () => {
		const batches: string[][] = [];
		const sender = createSender(me, async lines => {
			batches.push(lines);
			const ids = lines.map(line => JSON.parse(line).id);
			return { stored: ids.length - (batches.length == 1 ? 2 : 0), already: 0, refused: [], later: batches.length == 1 ? ids.slice(-2) : [], wait: 0 };
		}, go(), () => undefined);
		const events = Array.from({ length: 700 }, (_, i) => fake(at + i));
		await Promise.all([sender.add(events), sender.add(events.slice(0, 300))]);
		await sender.add([{ ...fake(at), pubkey: "f".repeat(64) }, null, fake(at, 20001)]);
		await sender.finish();
		expect(batches.map(b => b.length)).toEqual([500, 2, 200]);
		expect([sender.totals.found, sender.totals.stored, sender.totals.refused.size]).toEqual([700, 700, 2]);
	});
	it("keeps a batch under the size the server takes", async () => {
		const sizes: number[] = [];
		const sender = createSender(me, async lines => { sizes.push(lines.join("\n").length); return { stored: lines.length, already: 0, refused: [], later: [], wait: 0 }; }, go(), () => undefined);
		await sender.add(Array.from({ length: 60 }, () => ({ ...fake(at), content: "x".repeat(100000) })));
		await sender.finish();
		expect(sender.totals.stored).toBe(60);
		expect(Math.max(...sizes)).toBeLessThan(2 * 1024 * 1024);
	});
	it("waits when asked to and stops when the session ends", async () => {
		const answers = [new Response("{}", { status: 429, headers: { "Retry-After": "1" } }), new Response(JSON.stringify({ status: "success", stored: 1 }))];
		vi.stubGlobal("fetch", async () => answers.shift());
		expect(await postNotes(["{}"], go())).toMatchObject({ stored: 1 });
		vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ status: "error", message: "Unauthorized" }), { status: 401 }));
		await expect(postNotes(["{}"], go())).rejects.toThrow("Sign in again");
	});
	it("reads back a downloaded file, and lists", async () => {
		const events = Array.from({ length: 20 }, (_, i) => event(at + i, 1, [], "ñandú 日本"));
		const read = async (text: string) => { const out: unknown[] = []; for await (const e of fileEvents(new Blob([text]))) out.push(e); return out; };
		expect(await read(events.map(e => JSON.stringify(e)).join("\n") + "\n")).toEqual(events);
		expect(await read(JSON.stringify(events))).toEqual(events);
		expect(await read("{}\nbroken")).toEqual([{}, null]);
	});
});
