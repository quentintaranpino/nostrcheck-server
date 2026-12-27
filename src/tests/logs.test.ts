import { describe, test, expect, vi } from "vitest";

// Unit tests: no running server, Redis or database needed.
const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("../lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() } }));
vi.mock("../lib/media.js", () => ({ extractVideoFrames: vi.fn(async () => []) }));
vi.mock("../lib/config/core.js", () => ({ getConfig: vi.fn(() => "") }));

import { createLogGroups, messageShape } from "../lib/log-groups.js";
import { noteRefusal, reportRefusals } from "../lib/refusals.js";
import { videoVerdict } from "../lib/moderation/local.js";

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 27, 12, 30);

describe("Messages of the log together", () => {

	test("keys, addresses, files and numbers don't make a message different", () => {
		const one = messageShape(`headMedia - banned: ${"a1".repeat(32)} | 10.0.0.1`);
		expect(one).toBe(messageShape(`headMedia - banned: ${"b2".repeat(32)} | 192.168.1.20`));
		expect(messageShape("x | 2001:db8::1")).toBe(messageShape("x | 2a00:1450:4003:80e::200e"));
		expect(messageShape("took 12.5 s from https://a.example/1")).toBe(messageShape("took 3 s from https://b.example/2?c=3"));
		expect(messageShape("dbSelect - failed")).not.toBe(messageShape("dbInsert - failed"));
	});

	test("counts the repeated ones and keeps the last five", () => {
		const groups = createLogGroups(10);
		for (let i = 1; i <= 8; i++) groups.add("WARN", ` upload ${i} refused`, NOW + i * 1000);
		groups.add("ERROR", " disk gone", NOW);
		const { rows, total } = groups.list(0, 25, "desc", "date", "", []);
		expect(total).toBe(2);
		expect(rows[0]).toMatchObject({ severity: "WARN", message: "upload 8 refused", times: 8 });
		expect(rows[0].first.getTime()).toBe(NOW + 1000);
		expect(rows[0].latest.split("\n")).toHaveLength(5);
		expect(groups.list(0, 25, "desc", "date", "", [{ field: "severity", value: "ERROR" }]).rows.map(row => row.message)).toEqual(["disk gone"]);
		expect(groups.list(0, 25, "desc", "times", "DISK", []).total).toBe(1);
		expect(groups.list(0, 1, "asc", "constructor", "", []).rows[0].message).toBe("disk gone");
	});

	test("a flood of one message doesn't push out an error, and over the limit the oldest goes", () => {
		const groups = createLogGroups(2);
		groups.add("ERROR", "real problem", NOW);
		for (let i = 0; i < 5000; i++) groups.add("WARN", `refused ${i}`, NOW);
		expect(groups.list(0, 25, "desc", "date", "", []).total).toBe(2);
		groups.add("INFO", "started", NOW);
		expect(groups.list(0, 25, "desc", "date", "", []).rows.map(row => row.severity).sort()).toEqual(["INFO", "WARN"]);
	});

	test("the last day counts different errors", () => {
		const groups = createLogGroups(10);
		groups.add("ERROR", "old one", NOW - 30 * HOUR);
		groups.add("ERROR", "failed 1", NOW - 2 * HOUR);
		groups.add("ERROR", "failed 2", NOW);
		groups.add("FATAL", "gone", NOW);
		groups.add("WARN", "look", NOW);
		expect(groups.lastDay(NOW)).toEqual({ errors: 2, errorTimes: 3, warnings: 1 });
	});
});

describe("Refused requests", () => {
	test("one line an hour, only when they are many", () => {
		for (let i = 0; i < 20; i++) noteRefusal("uploads", "10.0.0.1");
		reportRefusals();
		expect(warn).not.toHaveBeenCalled();
		for (let i = 0; i < 600; i++) noteRefusal("uploads", i % 3 == 0 ? "10.0.0.2" : "10.0.0.1");
		reportRefusals();
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0][0]).toContain("uploads: 600 in the last hour from 2 addresses, 400 of them from 10.0.0.1");
	});
});

describe("Verdict of a video", () => {
	test("a frame the classifier could not look at doesn't make it unsafe", () => {
		expect(videoVerdict(["0", "0"]).code).toBe("0");
		expect(videoVerdict(["0", "99", "0"]).code).toBe("99");
		expect(videoVerdict(["99", "2"]).code).toBe("2");
		expect(videoVerdict([]).code).toBe("99");
	});
});
