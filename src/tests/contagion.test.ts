import { describe, test, expect, vi } from "vitest";

// Unit tests: no running server, Redis or database needed.
vi.mock("../lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../lib/redis/client.js", () => ({ initRedis: vi.fn(async () => ({ get: vi.fn(async () => null), set: vi.fn(async () => true) })) }));
vi.mock("../lib/database/core.js", () => ({ dbMultiSelect: vi.fn(async () => []), dbUpdate: vi.fn(async () => true) }));
vi.mock("../lib/audit/core.js", () => ({ logAuditEvent: vi.fn(async () => ({ status: "success", message: "" })) }));
vi.mock("../lib/security/cascade.js", () => ({ isPublicIp: () => true, isCloudflareEdge: () => false }));
vi.mock("../lib/security/tor.js", () => ({ isTorExit: () => false }));

import { getContagionKeys, getContagionWindow, pickContagionFiles, isFlaggingVerdict, toLocalDatetime, readContagionTrail, pickReleasableFiles, ContagionFile } from "../lib/moderation/contagion.js";

const PUBKEY = "a".repeat(64);
const SERVER = "b".repeat(64);
const shared = (ip: string): boolean => ip == "10.0.0.1" || ip == "185.220.101.1";

describe("Moderation contagion", () => {

	test("every verdict but SAFE spreads", () => {
		expect(isFlaggingVerdict("0")).toBe(false);
		expect(isFlaggingVerdict("1")).toBe(true);
		expect(isFlaggingVerdict("2")).toBe(true);
		expect(isFlaggingVerdict("99")).toBe(false);
	});

	test("pubkey and public IP are both followed", () => {
		expect(getContagionKeys(PUBKEY, "203.0.113.7", SERVER, shared)).toEqual({ pubkey: PUBKEY, ip: "203.0.113.7" });
		// Upper case hex is the same uploader.
		expect(getContagionKeys(PUBKEY.toUpperCase(), "203.0.113.7", SERVER, shared).pubkey).toBe(PUBKEY);
	});

	test("only the client of a forwarding chain counts", () => {
		expect(getContagionKeys(PUBKEY, "203.0.113.7, 172.70.1.1", SERVER, shared).ip).toBe("203.0.113.7");
	});

	test("shared addresses fall back to pubkey only", () => {
		expect(getContagionKeys(PUBKEY, "10.0.0.1", SERVER, shared)).toEqual({ pubkey: PUBKEY, ip: "" });
		expect(getContagionKeys(PUBKEY, "185.220.101.1", SERVER, shared)).toEqual({ pubkey: PUBKEY, ip: "" });
		expect(getContagionKeys(PUBKEY, "", SERVER, shared)).toEqual({ pubkey: PUBKEY, ip: "" });
	});

	test("the server's own pubkey and malformed pubkeys are never followed", () => {
		expect(getContagionKeys(SERVER, "203.0.113.7", SERVER, shared)).toEqual({ pubkey: "", ip: "203.0.113.7" });
		expect(getContagionKeys(SERVER.toUpperCase(), "10.0.0.1", SERVER, shared)).toEqual({ pubkey: "", ip: "" });
		expect(getContagionKeys("npub1xyz", "203.0.113.7", SERVER, shared).pubkey).toBe("");
		expect(getContagionKeys("", "203.0.113.7", "", shared).pubkey).toBe("");
	});

	test("local datetime matches mediafiles.date", () => {
		expect(toLocalDatetime(new Date(2026, 11, 6, 9, 5, 3))).toBe("2026-12-06 09:05:03");
	});

	test("window spans the day before the flagged upload and marks a fresh uploader", () => {
		const now = new Date(2026, 11, 6, 12, 0, 0);
		const uploaded = new Date(2026, 11, 6, 11, 0, 0);
		expect(getContagionWindow(uploaded, now)).toEqual({ from: "2026-12-05 11:00:00", to: "2026-12-06 12:00:00", markSuspect: true });
	});

	test("an old re-classified file cleans its own day but marks nobody", () => {
		const now = new Date(2026, 11, 6, 12, 0, 0);
		const uploaded = new Date(2026, 10, 1, 8, 0, 0);
		expect(getContagionWindow(uploaded, now)).toEqual({ from: "2026-10-31 08:00:00", to: "2026-11-02 08:00:00", markSuspect: false });
	});

	test("an unreadable upload date falls back to now", () => {
		const now = new Date(2026, 11, 6, 12, 0, 0);
		expect(getContagionWindow(new Date("nope"), now)).toEqual({ from: "2026-12-05 12:00:00", to: "2026-12-06 12:00:00", markSuspect: true });
	});

	test("only classifier approvals with no admin action qualify", () => {
		const trail = [
			{ originid: "1", source: "classifier", eventtype: "classified" },
			{ originid: "2", source: "classifier", eventtype: "classified" },
			{ originid: "2", source: "admin", eventtype: "checked_set" },
			{ originid: 4, source: "classifier", eventtype: "classified" },
			{ originid: "5", source: "admin", eventtype: "nsfw_unset" },
		];
		// 3 has no classifier row, 5 was set by hand only.
		expect(pickContagionFiles(["1", "2", "3", "4", "5"], trail)).toEqual({ eligible: ["1", "4"], reviewed: ["2", "5"] });
	});

	const HOUR = 60 * 60 * 1000;
	const file = (id: number, over: Partial<ContagionFile> = {}): ContagionFile =>
		({ id, pubkey: PUBKEY, ip: "203.0.113.7", time: 100 * HOUR, checked: 0, active: 1, nsfw: 0, held: 0, banned: 0, ...over });
	const row = (id: number, source: string, eventtype: string, new_value: string, details: object = {}) =>
		({ originid: String(id), source, eventtype, new_value, payload: JSON.stringify({ details }) });
	const unsafe = (id: number) => row(id, "classifier", "classified", "0", { code: "2", description: "UNSAFE" });
	const heldSafe = (id: number, heldBy = "pubkey", contagionFrom = 0) => row(id, "classifier", "classified", "0", { code: "0", heldBy, contagionFrom });
	const sentBack = (id: number, from: number) => [row(id, "classifier", "classified", "1", { code: "0" }), row(id, "classifier", "checked_unset", "0", { contagionFrom: from })];
	const release = (files: ContagionFile[], trail: any[]): number[] => pickReleasableFiles(files, readContagionTrail(trail));

	test("approving the flagged file releases what it held", () => {
		const trail = [unsafe(1), heldSafe(2), ...sentBack(3, 1)];
		expect(release([file(1, { checked: 1 }), file(2), file(3)], trail)).toEqual([2, 3]);
	});

	test("a flagged file pending, NSFW, banned or hidden keeps the rest held", () => {
		const trail = [unsafe(1), unsafe(4), heldSafe(2)];
		expect(release([file(1), file(2)], trail)).toEqual([]);
		for (const bad of [{ checked: 0 }, { nsfw: 1 }, { banned: 1 }, { active: 0 }]) {
			expect(release([file(1, { checked: 1 }), file(4, { checked: 1, ...bad }), file(2)], trail)).toEqual([]);
		}
	});

	test("deleting the flagged file doesn't release the rest", () => {
		const approved = file(4, { checked: 1 });
		expect(release([approved, file(3)], [unsafe(4), ...sentBack(3, 1)])).toEqual([]);
		expect(release([approved, file(2)], [unsafe(4), heldSafe(2, "pubkey", 1)])).toEqual([]);
	});

	test("only files this rule holds are released", () => {
		const approved = file(1, { checked: 1 });
		// Tor guest, flagged itself, engine failure.
		expect(release([approved, file(2, { held: 1 })], [unsafe(1), heldSafe(2, "tor guest")])).toEqual([]);
		expect(release([approved, file(2)], [unsafe(1), row(2, "classifier", "classified", "0", { code: "99" })])).toEqual([]);
		// An admin or a report already acted on it.
		expect(release([approved, file(2)], [unsafe(1), heldSafe(2), row(2, "admin", "checked_unset", "0")])).toEqual([]);
		expect(release([approved, file(2)], [unsafe(1), heldSafe(2), row(2, "report", "illegal_report", "")])).toEqual([]);
		expect(release([approved, file(2, { active: 0 }), file(3, { nsfw: 1 })], [unsafe(1), heldSafe(2), heldSafe(3)])).toEqual([]);
	});

	test("only the same uploader within a day counts", () => {
		const trail = [unsafe(1), heldSafe(2), heldSafe(3, "ip")];
		const approved = file(1, { checked: 1 });
		const stranger = { pubkey: "c".repeat(64), ip: "198.51.100.1" };
		expect(release([approved, file(2, stranger)], trail)).toEqual([]);
		expect(release([approved, file(2, { time: 130 * HOUR })], trail)).toEqual([]);
		expect(release([approved, file(3, { pubkey: stranger.pubkey })], trail)).toEqual([3]);
		// No IP and no pubkey to follow are not a match between themselves.
		expect(release([file(1, { checked: 1, pubkey: "", ip: "" }), file(2, { pubkey: "", ip: "" })], trail)).toEqual([]);
	});

	test("an unreadable verdict on a rejected file counts as flagged", () => {
		const trail = [unsafe(1), { ...unsafe(4), payload: "{" }, heldSafe(2)];
		expect(release([file(1, { checked: 1 }), file(4), file(2)], trail)).toEqual([]);
	});

	test("an empty trail (a failed read included) changes nothing", () => {
		expect(pickContagionFiles(["1", "2"], [])).toEqual({ eligible: [], reviewed: [] });
	});

});
