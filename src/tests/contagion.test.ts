import { describe, test, expect, vi } from "vitest";

// Unit tests: no running server, Redis or database needed.
vi.mock("../lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../lib/redis/client.js", () => ({ initRedis: vi.fn(async () => ({ get: vi.fn(async () => null), set: vi.fn(async () => true) })) }));
vi.mock("../lib/database/core.js", () => ({ dbMultiSelect: vi.fn(async () => []), dbUpdate: vi.fn(async () => true) }));
vi.mock("../lib/audit/core.js", () => ({ logAuditEvent: vi.fn(async () => ({ status: "success", message: "" })) }));
vi.mock("../lib/security/cascade.js", () => ({ isPublicIp: () => true, isCloudflareEdge: () => false }));
vi.mock("../lib/security/tor.js", () => ({ isTorExit: () => false }));

import { getContagionKeys, getContagionWindow, pickContagionFiles, isFlaggingVerdict, toLocalDatetime } from "../lib/moderation/contagion.js";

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

	test("an empty trail (a failed read included) changes nothing", () => {
		expect(pickContagionFiles(["1", "2"], [])).toEqual({ eligible: [], reviewed: [] });
	});

});
