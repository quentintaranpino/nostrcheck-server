import { afterEach, describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { addRelay, addServer, hostKey, isPublicHost, readAddress, setAddress, setServers } from "../src/client/lib/nostr-lists.js";
import { publishNext, readLatest } from "../src/client/lib/replaceable.js";
import { planOf } from "../src/client/lib/setup-key.js";

const sk = generateSecretKey();
const me = getPublicKey(sk);
const at = Math.floor(Date.now() / 1000) - 1000;
const event = (kind: number, tags: string[][], content = "", when = at) => finalizeEvent({ kind, created_at: when, tags, content }, sk);

describe("lists on Nostr", () => {
	it("adds a media server first or last and keeps the rest", () => {
		const list = event(10063, [["server", "https://a.com/"], ["alt", "x"], ["server", "https://b.com"]]);
		expect(addServer(list, "https://cdn.c.com", false).tags).toEqual([["server", "https://a.com/"], ["server", "https://b.com"], ["server", "https://cdn.c.com"], ["alt", "x"]]);
		expect(addServer(list, "https://cdn.c.com", true).tags[0]).toEqual(["server", "https://cdn.c.com"]);
		// The same server under its other name moves, it isn't listed twice.
		expect(addServer(list, "https://cdn.a.com", false).tags.filter(t => t[0] == "server").map(t => t[1])).toEqual(["https://b.com", "https://cdn.a.com"]);
	});
	it("adds a relay to the list, or starts one that isn't alone", () => {
		const list = event(10002, [["r", "wss://a.com", "write"], ["r", "wss://b.com"]]);
		expect(addRelay(list, "wss://relay.c.com").tags).toEqual([...list.tags, ["r", "wss://relay.c.com"]]);
		expect(addRelay(list, "wss://a.com").tags).toEqual([["r", "wss://b.com"], ["r", "wss://a.com"]]);
		const first = addRelay(null, "wss://relay.c.com").tags;
		expect(first.length).toBeGreaterThan(2);
		expect(first.at(-1)).toEqual(["r", "wss://relay.c.com"]);
	});
	it("changes only the address of the profile, never a broken one", () => {
		const next = setAddress(event(0, [["i", "github"]], '{"name":"ana","nip05":"old@x.com","other":1}'), "ana@y.com");
		expect(JSON.parse(next!.content)).toEqual({ name: "ana", nip05: "ana@y.com", other: 1 });
		expect(next!.tags).toEqual([["i", "github"]]);
		expect(setAddress(event(0, [], "not json"), "ana@y.com")).toBeNull();
		expect(readAddress(event(0, [], "null"))).toBe("");
	});
	it("keeps the entries of the server list it doesn't understand", () => {
		const list = event(10063, [["server", "HTTPS://A.com", "extra"], ["server", "b.com"], ["x", "1"]]);
		expect(addServer(list, "https://c.com", false).tags).toEqual([["server", "HTTPS://A.com", "extra"], ["server", "https://c.com"], ["server", "b.com"], ["x", "1"]]);
		expect(setServers(list, []).tags).toEqual([["server", "b.com"], ["x", "1"]]);
	});
	it("tells hosts apart", () => {
		expect(hostKey("https://cdn.Nostrcheck.me/")).toBe(hostKey("wss://relay.nostrcheck.me"));
		for (const host of ["localhost:3000", "relay.localhost", "192.168.1.4", "10.0.0.2:80", "umbrel.local", "[::1]"]) expect(isPublicHost(host)).toBe(false);
		for (const host of ["nostrcheck.me", "cdn.nostrcheck.me", "8.8.8.8", "10.example.com"]) expect(isPublicHost(host)).toBe(true);
	});
});

describe("reading before replacing", () => {
	afterEach(() => { vi.unstubAllGlobals(); });
	const fakeRelays = (held: (url: string) => object[] | null) => {
		const sent: any[] = [];
		vi.stubGlobal("window", { setTimeout, nostr: { signEvent: async (e: any) => finalizeEvent(e, sk) } });
		vi.stubGlobal("WebSocket", class {
			on: Record<string, ((e: any) => void)[]> = {};
			constructor(private url: string) { setTimeout(() => this.emit(held(url) ? "open" : "error", {})); }
			addEventListener(type: string, fn: (e: any) => void) { (this.on[type] ||= []).push(fn); }
			emit(type: string, e: object) { for (const fn of this.on[type] || []) fn(e); }
			send(text: string) {
				const [type, id, filter] = JSON.parse(text);
				const reply = (...data: unknown[]) => this.emit("message", { data: JSON.stringify(data) });
				if (type == "EVENT") { sent.push({ url: this.url, event: id }); reply("OK", id.id, true, ""); return; }
				for (const e of (held(this.url) || []) as any[]) if ((!filter.kinds || filter.kinds.includes(e.kind)) && e.created_at <= (filter.until ?? Infinity)) reply("EVENT", id, e);
				reply("EOSE", id);
			}
			close() { /* nothing */ }
		});
		return sent;
	};
	const usual = ["wss://one", "wss://two"];

	it("reads the relays of the person too, and isn't sure without them", async () => {
		const mine = event(10002, [["r", "wss://mine"]]);
		const servers = event(10063, [["server", "https://a.com"]]);
		fakeRelays(url => url == "wss://mine" ? [servers] : [mine]);
		const found = await readLatest(me, [10063], usual);
		expect([found.sure, found.events.get(10063)?.id]).toEqual([true, servers.id]);
		fakeRelays(url => url == "wss://mine" ? null : [mine]);
		expect((await readLatest(me, [10063], usual)).sure).toBe(false);
		fakeRelays(url => url == "wss://one" ? [] : null);
		expect((await readLatest(me, [10063], usual)).sure).toBe(false);
	});
	it("needs more relays to say there is no list than to change one", async () => {
		const five = ["wss://a", "wss://b", "wss://c", "wss://d"];
		fakeRelays(url => ["wss://a", "wss://b"].includes(url) ? [] : null);
		expect((await readLatest(me, [10002], five)).sure).toBe(false);
		fakeRelays(url => url == "wss://d" ? null : []);
		expect((await readLatest(me, [10002], five)).sure).toBe(true);
		fakeRelays(url => ["wss://a", "wss://b"].includes(url) ? [event(10002, [["r", "wss://a"]])] : null);
		expect((await readLatest(me, [10002], five)).sure).toBe(true);
		// This server doesn't count as one of them.
		vi.stubGlobal("location", { origin: "https://ours.com" });
		fakeRelays(url => ["wss://relay.ours.com", "wss://one"].includes(url) ? [] : null);
		expect((await readLatest(me, [10002], ["wss://relay.ours.com", ...usual])).sure).toBe(false);
	});
	it("lets a key made today start its lists with several relays down", async () => {
		const five = ["wss://a", "wss://b", "wss://c", "wss://d", "wss://e"];
		const up = ["wss://a", "wss://b", "wss://c"];
		fakeRelays(url => up.includes(url) ? [] : null);
		expect((await readLatest(me, [10002], five)).sure).toBe(true);
		// Its first profile went out a moment ago.
		fakeRelays(url => up.includes(url) ? [event(0, [], "{}")] : null);
		expect((await readLatest(me, [0, 10002], five)).sure).toBe(true);
		// One that somebody already knew may have a list on the others.
		fakeRelays(url => up.includes(url) ? url == "wss://c" ? [event(1, [], "hello", at - 90000)] : [] : null);
		expect((await readLatest(me, [10002], five)).sure).toBe(false);
		fakeRelays(url => ["wss://a", "wss://b"].includes(url) ? [] : null);
		expect((await readLatest(me, [10002], five)).sure).toBe(false);
	});
	it("isn't published once nobody waits for it", async () => {
		const sent = fakeRelays(() => []);
		const current = await readLatest(me, [10063], usual);
		expect(await publishNext(me, { kind: 10063, tags: [], content: "" }, current, "", () => false)).toBeNull();
		expect(sent).toEqual([]);
	});
	it("publishes a newer event, everywhere the person writes", async () => {
		const before = event(10063, [], "", at + 1300);
		const sent = fakeRelays(url => url == "wss://one" ? [event(10002, [["r", "wss://mine"], ["r", "wss://ro", "read"]]), before] : []);
		const current = await readLatest(me, [10063], usual);
		expect(await publishNext(me, { kind: 10063, tags: [["server", "https://a.com"]], content: "" }, current, "")).toMatchObject({ kind: 10063, pubkey: me });
		expect(sent.map(s => s.url).sort()).toEqual(["wss://mine", "wss://one", "wss://two"]);
		expect(sent[0].event.created_at).toBeGreaterThan(before.created_at);
	});
});

describe("setting up a key", () => {
	it("says what each part changes, and leaves another address unticked", () => {
		expect(planOf("address", undefined, "ana@y.com")).toMatchObject({ tick: true, note: "Starts your profile" });
		expect(planOf("address", event(0, [], '{"nip05":"ana@x.com"}'), "ana@y.com")).toMatchObject({ tick: false, note: "Instead of ana@x.com" });
		expect(planOf("address", event(0, [], '{"nip05":"Ana@y.com"}'), "ana@y.com").next).toBeNull();
		expect(planOf("address", event(0, [], "broken"), "ana@y.com").next).toBeNull();
		expect(planOf("relay", undefined, "wss://relay.y.com").next!.tags.length).toBeGreaterThan(2);
		expect(planOf("relay", event(10002, [["r", "wss://y.com"]]), "wss://relay.y.com").next).toBeNull();
		expect(planOf("blossom", event(10063, [["server", "https://a.com"]]), "https://cdn.y.com").next!.tags).toEqual([["server", "https://a.com"], ["server", "https://cdn.y.com"]]);
		expect(planOf("blossom", undefined, "http://localhost:3000")).toMatchObject({ next: null, tick: false });
	});
});
