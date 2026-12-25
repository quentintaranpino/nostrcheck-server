import { afterEach, describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { changeList, setFollow } from "../src/client/lib/follow.js";

const sk = generateSecretKey();
const viewer = getPublicKey(sk);
const [a, b, target] = ["a", "b", "c"].map(c => c.repeat(64));
const list = (tags: string[][], at: number, content = "") => finalizeEvent({ kind: 3, created_at: at, tags, content }, sk);
const at = Math.floor(Date.now() / 1000) - 1000;

/** Relays in memory: `held` is what each one stores, null when it never connects. Returns what was published. */
const fakeRelays = (held: (url: string) => object[] | null) => {
	const sent: any[] = [];
	vi.stubGlobal("window", { setTimeout, nostr: { getPublicKey: async () => viewer, signEvent: async (e: any) => finalizeEvent(e, sk) } });
	vi.stubGlobal("WebSocket", class {
		on: Record<string, ((e: any) => void)[]> = {};
		constructor(private url: string) { setTimeout(() => this.emit(held(url) ? "open" : "error", {})); }
		addEventListener(type: string, fn: (e: any) => void) { (this.on[type] ||= []).push(fn); }
		emit(type: string, e: object) { for (const fn of this.on[type] || []) fn(e); }
		send(text: string) {
			const [type, id, filter] = JSON.parse(text);
			const reply = (...data: unknown[]) => this.emit("message", { data: JSON.stringify(data) });
			if (type == "EVENT") { sent.push(id); reply("OK", id.id, true, ""); return; }
			for (const event of (held(this.url) || []) as any[]) if (filter.kinds.includes(event.kind)) reply("EVENT", id, event);
			reply("EOSE", id);
		}
		close() { /* nothing */ }
	});
	return sent;
};
const never = async () => { throw new Error("should not ask"); };

describe("following", () => {
	afterEach(() => { vi.unstubAllGlobals(); });

	it("changes one entry and keeps the rest as it was", () => {
		const event = list([["p", a, "wss://r", "ana"], ["t", "x"], ["p", b]], at, "{relays}");
		expect(changeList(event, target, true)).toEqual({ tags: [...event.tags, ["p", target]], content: "{relays}" });
		expect(changeList(event, a, false)).toEqual({ tags: [["t", "x"], ["p", b]], content: "{relays}" });
		expect(changeList(event, a, true).tags).toEqual(event.tags);
	});
	it("leaves the list alone when the relays don't answer", async () => {
		const sent = fakeRelays(() => null);
		expect(await setFollow(viewer, target, true, "", never)).toContain("did not answer");
		expect(sent.length).toBe(0);
	});
	it("asks before starting a first list", async () => {
		const sent = fakeRelays(() => []);
		expect(await setFollow(viewer, target, true, "", async () => false)).toBe("Nothing was changed.");
		expect(sent.length).toBe(0);
	});
	it("starts from the newest list with a valid signature", async () => {
		const old = list([["p", a]], at);
		const newer = list([["p", a], ["p", b]], at + 10);
		const forged = { ...list([], at + 20), content: "changed" };
		const sent = fakeRelays(url => url.includes("damus") ? [forged, old] : url.includes("nos.lol") ? [newer] : [old]);
		expect(await setFollow(viewer, target, true, "", never)).toBe("");
		expect(new Set(sent.map(e => e.id)).size).toBe(1);
		expect(sent[0].tags).toEqual([["p", a], ["p", b], ["p", target]]);
		// The relays still serve the old one: the change just made isn't lost.
		sent.length = 0;
		expect(await setFollow(viewer, a, false, "", never)).toBe("");
		expect(sent[0].tags).toEqual([["p", b], ["p", target]]);
	});
});
