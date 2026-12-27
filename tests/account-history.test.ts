import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import fs from "fs";
import os from "os";
import path from "path";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { Event } from "nostr-tools";

// Download and import against the real relay code. MySQL, Redis and the config are stand-ins;
// the LMDB part reads with the compiled worker in dist/, and is skipped without it.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "account-history-"));
const state = vi.hoisted(() => ({
	settings: {} as Record<string, unknown>,
	off: "",
	rows: [] as any[],
	queries: [] as string[],
	me: "",
	banned: new Set<string>(),
	fail: false,
	told: [] as string[],
}));
Object.assign(state.settings, {
	"relay.memoryDays": 90, "relay.workers": 2, "relay.storage": "mysql", "relay.lmdb.path": dir, "relay.lmdb.minFreeMB": 0,
	"relay.limitation.created_at_lower_limit": 94608000, "relay.limitation.created_at_upper_limit": 900, "relay.limitation.max_event_tags": 100, "relay.limitation.max_content_length": 5000, "relay.limitation.max_message_length": 50000,
	"media.maxMBfilesize": 1, "payments.satoshi.mediaMaxSatoshi": 100, "security.media.maxUploadsMinute": 10,
});

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../src/lib/diagnostics.js", () => ({ registerGauge: vi.fn() }));
vi.mock("../src/lib/config/core.js", () => ({
	getConfig: (_tenant: string | null, keyPath: string[]) => state.settings[keyPath.join(".")],
	getTenants: () => [], getModules: () => [], getFullConfig: () => ({}), setConfig: vi.fn(), toConfigList: () => [],
	isModuleEnabled: (name: string) => state.off != name,
	initGlobalConfig: vi.fn(),
}));
vi.mock("../src/lib/redis/client.js", () => ({ initRedis: async () => ({ get: async () => null, set: async () => true, setNX: async () => true, incrementWithExpire: async () => 1 }) }));
vi.mock("../src/lib/database/tables.js", () => ({ isIndexJobRunning: () => false }));
vi.mock("../src/lib/database/core.js", () => {
	const run = async (sql: string, params: any[] = []) => {
		state.queries.push(sql);
		if (state.fail) throw new Error("connection lost");
		if (sql.startsWith("SELECT kind FROM events")) return [[...new Set(state.rows.filter(row => row.pubkey == params[0]).map(row => row.kind))].map(kind => ({ kind }))];
		if (sql.startsWith("SELECT event_id FROM events WHERE event_id IN")) return [state.rows.filter(row => params.includes(row.event_id))];
		if (sql.includes("UNION ALL") || sql.includes("e.pubkey = ? AND e.kind = ?")) {
			const limit = Number(/\) b ORDER BY b\.created_at DESC, b\.event_id DESC LIMIT (\d+)/.exec(sql)?.[1]);
			const found: any[] = [];
			for (let i = 0; i + 2 < params.length; i += 3) found.push(...state.rows.filter(row => row.pubkey == params[i] && row.kind == params[i + 1] && row.created_at <= params[i + 2]));
			return [found.sort((a, b) => b.created_at - a.created_at || (a.event_id < b.event_id ? 1 : -1)).slice(0, limit)];
		}
		return [[]];
	};
	return {
		connect: async () => ({ execute: run, query: async () => [[]] }),
		dbSimpleSelect: async (_table: string, sql: string, _extra: string, params: unknown[]) => { const found = (await run(sql, params))[0]; return found.length ? found : ""; },
		dbMultiSelect: vi.fn(async (_fields: string[], table: string, _where: string, params: unknown[]) => table == "mediafiles" ? [{ hash: "a".repeat(64) }].filter(row => params.includes(row.hash)) : []),
		dbSelect: vi.fn(async () => ""), dbInsert: vi.fn(), dbUpdate: vi.fn(async () => true), dbUpsert: vi.fn(), dbDelete: vi.fn(async () => true), dbBulkInsert: vi.fn(async () => 0),
	};
});
vi.mock("../src/lib/relay/workers.js", () => ({
	enqueueRelayTask: async (task: { fn: (...args: unknown[]) => unknown, args: unknown[] }) => ({ enqueued: true, result: await task.fn(...task.args) }),
	getEvents: vi.fn(), getPendingHeavyTasks: vi.fn(), getPendingLightTasks: vi.fn(), getRelayHeavyWorkerLength: vi.fn(), getRelayLightWorkerLength: vi.fn(), getRelayQueueLength: vi.fn(), relayWorkers: 2,
}));
vi.mock("../src/lib/plugins/core.js", () => ({
	askPlugins: async (_hook: string, _host: string, data: any) => data.event.content != "refused by a plugin" ? { allowed: true, reason: "", failed: false } : { allowed: false, reason: "this relay takes no notes about plugins", failed: false },
	tellPlugins: (hook: string, _host: string, data: any) => { state.told.push(`${hook} ${data.event.id}`); },
}));
vi.mock("../src/lib/security/banned.js", () => ({ isEntityBanned: async (id: string) => state.banned.has(id) }));
vi.mock("../src/lib/security/ips.js", () => ({ getClientInfo: () => ({ ip: "1.2.3.4", host: "x" }), isIpAllowed: vi.fn() }));
vi.mock("../src/lib/authorization.js", () => ({ parseAuthHeader: vi.fn() }));
vi.mock("../src/lib/payments/core.js", () => ({ calculateSatoshi: (_tenant: string, _mode: string, size: number) => size > 1000 ? 5 : 0 }));
vi.mock("../src/lib/quota.js", () => ({ getQuota: async () => ({ limit: 1000, used: 1500 }), UNSTORED_STATUS: ["error"] }));
vi.mock("../src/controllers/account.js", () => ({ accountKey: async (_req: unknown, res: any) => {
	res.locals.reqInfo = { ip: "1.2.3.4", reqcount: 0, banned: false, domainId: 1, domain: "x.com", comments: "" };
	return state.me;
} }));

import { downloadAccountEvents, importAccountEvents, missingAccountFiles } from "../src/controllers/accounthistory.js";
import { eventStore } from "../src/interfaces/relay.js";
import { hideRelayEvents } from "../src/lib/relay/bans.js";
import { addSubscription } from "../src/lib/relay/core.js";
import { closeRelayStore, getRelayStore, initRelayStore, isServingFromStore } from "../src/lib/relay/store/shadow.js";
import { IMPORT_DONE_MARK, setFollowed, setStoreMark } from "../src/lib/relay/store/env.js";

const sk = generateSecretKey();
state.me = getPublicKey(sk);
const now = Math.floor(Date.now() / 1000);
const event = (when: number, kind = 1, tags: string[][] = [], content = `note ${when}`, key = sk): Event => {
	const { id, pubkey, created_at, sig } = finalizeEvent({ kind, created_at: when, tags, content }, key);
	return { id, pubkey, created_at, kind, tags, content, sig };
};
// As storeEvents leaves them.
const store = (...events: Event[]) => { for (const e of events) state.rows.push({ event_id: e.id, pubkey: e.pubkey, kind: e.kind, created_at: e.created_at, content: e.content, sig: e.sig, tenantid: 1, metadata: "{}", tags: JSON.stringify(e.tags.map(t => [t[0], t[1] || "", t.length > 2 ? JSON.stringify(t.slice(2)) : null])) }); };

class FakeResponse extends EventEmitter {
	locals: any = {}; headers: Record<string, string> = {}; code = 200; body: any = ""; headersSent = false; destroyed = false; ended = false; slow = false;
	status(code: number) { this.code = code; return this; }
	setHeader(name: string, value: string) { this.headers[name] = String(value); }
	send(body: unknown) { this.body = body; this.headersSent = true; return this; }
	write(text: string) { this.headersSent = true; this.body += text; if (this.slow) setTimeout(() => this.emit("drain"), 5); return !this.slow; }
	end() { this.ended = true; this.headersSent = true; this.emit("close"); }
	destroy() { this.destroyed = true; this.emit("close"); }
}
const call = async (handler: (req: any, res: any) => Promise<unknown>, body?: unknown, res = new FakeResponse()) => {
	await handler({ hostname: "x.com", body }, res);
	return res;
};
const lines = (res: FakeResponse): Event[] => String(res.body).split("\n").filter(Boolean).map(line => JSON.parse(line));
const bring = async (...events: unknown[]) => (await call(importAccountEvents, events.map(e => JSON.stringify(e)).join("\n"))).body;

beforeEach(() => {
	state.rows.length = state.queries.length = 0;
	state.off = "";
	state.fail = false;
	state.banned.clear();
	eventStore.pending.clear(); eventStore.pendingArchive.clear(); eventStore.pendingDelete.clear(); eventStore.eventIndex.clear(); eventStore.replaceableIndex.clear();
	eventStore.memoryHorizon = now - 90 * 86400;
	eventStore.relayEventsLoaded = true;
});
afterAll(async () => { await closeRelayStore(); fs.rmSync(dir, { recursive: true, force: true }); });

describe("GET /account/events", () => {
	it("sends the person's own signed events, private ones included, newest first", async () => {
		const mine = [event(now - 10), event(now - 20, 4, [["p", "b".repeat(64)]], "x?iv=y"), event(now - 30, 1, [["-"], ["e", "c".repeat(64), "", "root"]]), event(now - 40, 7), event(now - 200 * 86400)];
		store(...mine, event(now - 15, 1, [], "", generateSecretKey()));
		const slow = new FakeResponse();
		slow.slow = true;
		const res = await call(downloadAccountEvents, undefined, slow);
		expect(lines(res)).toEqual(mine);
		expect([res.ended, res.headers["Content-Type"].split(";")[0], res.headers["Cache-Control"]]).toEqual([true, "application/x-ndjson", "no-store"]);
		expect(res.headers["Content-Disposition"]).toMatch(/^attachment; filename="nostr-notes-[\d-]+\.jsonl"$/);
	});
	it("includes what the database doesn't have yet and leaves out what was removed or expired", async () => {
		const [kept, removed, expired, waiting] = [event(now - 10), event(now - 20), event(now - 30, 1, [["expiration", String(now - 5)]]), event(now - 15)];
		store(kept, removed, expired);
		hideRelayEvents([removed.id]);
		eventStore.pending.set(waiting.id, { ...waiting, tenantid: 1 });
		expect(lines(await call(downloadAccountEvents)).map(e => e.id)).toEqual([kept.id, waiting.id]);
	});
	it("doesn't pass a part for the whole", async () => {
		state.fail = true;
		expect((await call(downloadAccountEvents)).code).toBe(500);
		state.fail = false;
		store(...Array.from({ length: 260 }, (_, i) => event(now - i)));
		const res = new FakeResponse();
		const write = res.write.bind(res);
		res.write = (text: string) => { state.fail = true; return write(text); };
		await call(downloadAccountEvents, undefined, res);
		expect([res.destroyed, res.ended]).toEqual([true, false]);
	});
	it("runs once per key, and not without the relay", async () => {
		store(event(now));
		const [first, second] = await Promise.all([call(downloadAccountEvents), call(downloadAccountEvents)]);
		expect([first.code, second.code].sort()).toEqual([200, 409]);
		expect((await call(downloadAccountEvents)).code).toBe(200);
		state.off = "relay";
		expect((await call(downloadAccountEvents)).code).toBe(403);
	});
});

describe("POST /account/events", () => {
	it("takes notes of any age through the relay's own path", async () => {
		const [recent, old, protectedNote] = [event(now - 100), event(now - 200 * 86400), event(now - 50, 1, [["-"]])];
		expect(await bring(recent, old, protectedNote)).toMatchObject({ status: "success", stored: 3, already: 0, refused: [], later: [] });
		expect([eventStore.pending.has(recent.id), eventStore.pendingArchive.has(old.id), eventStore.pending.has(protectedNote.id)]).toEqual([true, true, true]);
		// Again: nothing new, whether it is in memory or in the database.
		expect(await bring(recent, protectedNote)).toMatchObject({ stored: 0, already: 2 });
		store(old);
		expect(await bring(old)).toMatchObject({ stored: 0, already: 1 });
	});
	it("applies the rules of the relay", async () => {
		const forged = { ...event(now - 5), content: "changed" };
		const banned = event(now - 6);
		state.banned.add(banned.id);
		const answer = await bring(forged, banned, event(now - 5 * 365 * 86400), event(now - 7, 1, [], "x".repeat(6000)), event(now - 8, 1, [], "refused by a plugin"), event(now - 9, 1, [["expiration", String(now - 1)]]), event(now - 10, 1, [], "", generateSecretKey()), event(now - 11));
		expect(answer.stored).toBe(1);
		expect(answer.refused.map((r: any) => r.reason).sort()).toEqual(["Blocked by the moderators of this server", "Not accepted by the rules of this relay", "Older than this relay keeps", "Signed by another key", "Their signature is not valid", "They had an expiry date that has passed", "Too big for this relay"]);
	});
	it("keeps the last version of a profile and doesn't bring back what was deleted", async () => {
		const [older, newer, gone] = [event(now - 100, 0, [], "{}"), event(now - 50, 0, [], '{"name":"a"}'), event(now - 70)];
		const answer = await bring(older, gone, newer, event(now - 60, 5, [["e", gone.id]]));
		expect(answer).toMatchObject({ stored: 2, already: 0 });
		expect(answer.refused.map((r: any) => r.reason).sort()).toEqual(["A newer version is already here", "You had deleted them"]);
		expect([eventStore.pending.has(newer.id), eventStore.pending.has(older.id), eventStore.pending.has(gone.id)]).toEqual([true, false, false]);
	});
	it("tells the client why a plugin refused, and the plugins what was stored", async () => {
		const { takeOwnEvent } = await import("../src/controllers/relay.js");
		const reqInfo: any = { ip: "1.2.3.4", reqcount: 0, banned: false, domainId: 1, domain: "x.com", comments: "" };
		const [refused, taken] = [event(now - 400, 1, [], "refused by a plugin"), event(now - 401)];
		state.told = [];
		expect(await takeOwnEvent(refused, reqInfo)).toEqual({ accepted: false, message: "blocked: this relay takes no notes about plugins" });
		expect((await takeOwnEvent(taken, reqInfo)).accepted).toBe(true);
		expect(state.told).toEqual([`event.after ${taken.id}`]);
	});
	it("doesn't flood who has the feed open", async () => {
		const heard: string[] = [];
		const socket: any = { readyState: 1, reqInfo: { domain: "x.com", domainId: 1 }, send: vi.fn() };
		state.settings["relay.limitation.max_subscriptions"] = 10;
		addSubscription("s", socket, e => heard.push(e.id));
		expect((await bring(event(now - 300))).stored).toBe(1);
		expect(heard).toEqual([]);
	});
	it("refuses a wrong body, too many events and who isn't a member", async () => {
		expect((await call(importAccountEvents, {})).code).toBe(415);
		expect((await call(importAccountEvents, "")).code).toBe(400);
		expect((await call(importAccountEvents, "{}\n".repeat(501))).code).toBe(413);
		state.settings["relay.limitation.auth_required"] = true;
		expect((await call(importAccountEvents, "{}")).code).toBe(403);
		delete state.settings["relay.limitation.auth_required"];
	});
});

describe("with the LMDB store serving", () => {
	it.skipIf(!fs.existsSync(path.resolve("./dist/lib/relay/workers/storeQuery.js")))("imports into it and downloads from it", async () => {
		state.settings["relay.storage"] = "lmdb";
		initRelayStore(async () => false);
		await setStoreMark(getRelayStore()!, IMPORT_DONE_MARK, String(now));
		await setFollowed(getRelayStore()!, now);
		for (let i = 0; i < 100 && !isServingFromStore(); i++) await new Promise(resolve => setTimeout(resolve, 20));
		expect(isServingFromStore()).toBe(true);

		const mine = Array.from({ length: 300 }, (_, i) => event(now - Math.floor(i / 3), i % 10 == 0 ? 4 : 1, i % 10 == 0 ? [["p", "b".repeat(64)]] : [["-"]], `note ${i}`));
		expect(await bring(...mine)).toMatchObject({ stored: 300, refused: [], later: [] });
		state.queries.length = 0;
		const got = lines(await call(downloadAccountEvents));
		expect(got.length).toBe(300);
		expect(new Map(got.map(e => [e.id, e]))).toEqual(new Map(mine.map(e => [e.id, e])));
		expect(got.map(e => e.created_at)).toEqual(got.map(e => e.created_at).sort((a, b) => b - a));
		// Nothing was asked to MySQL.
		expect(state.queries).toEqual([]);
	}, 60000);
});

describe("POST /account/files/missing", () => {
	it("says what is missing, what costs and the room left", async () => {
		const [here, free, paid] = ["a", "b", "c"].map(c => c.repeat(64));
		const { body } = await call(missingAccountFiles, { files: [{ sha256: here, size: 1 }, { sha256: free, size: 10 }, { sha256: paid, size: 2000 }, { sha256: "x", size: 1 }, null] });
		expect(body).toMatchObject({ status: "success", files: [{ sha256: free, sats: 0 }, { sha256: paid, sats: 5 }], room: 0, maxSize: 1048576, perMinute: 10 });
		expect((await call(missingAccountFiles, { files: Array.from({ length: 5001 }, (_, i) => ({ sha256: i.toString(16).padStart(64, "0"), size: 1 })) })).code).toBe(413);
	});
});
