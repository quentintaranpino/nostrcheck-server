import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/database/core.js", () => ({ dbMultiSelect: vi.fn(), dbUpdate: vi.fn() }));

import { matchReports, typeOf } from "../src/lib/reports.js";

describe("reports still to handle", () => {

	const a = "a".repeat(64), b = "b".repeat(64), gone = "c".repeat(64);
	const named = (report: number, hash: string, type = "illegal", text = "", at = 100) => ({ report, hash, type, text, at });
	const file = (id: number, hash: string, banned = false, original_hash = hash, nsfw = false) => ({ id, hash, original_hash, banned, nsfw });

	it("are the ones about a file that is here and not banned", () => {
		const open = matchReports([named(1, a), named(2, b), named(3, gone)], [file(10, a), file(11, b, true)]);
		expect([...open.files.keys()]).toEqual([10]);
		expect([...open.reports.keys()]).toEqual([1]);
		expect([...open.hashes]).toEqual([a]);
	});

	it("find the file by the hash it is served with too, once", () => {
		const open = matchReports([named(1, a), named(1, b)], [file(10, a, false, b)]);
		expect(open.files.get(10)?.count).toBe(1);
	});

	it("add up for a file, with what they say and since when", () => {
		const open = matchReports([named(2, a, "nudity", "again", 300), named(1, a, "illegal", "bad", 200), named(3, a, "illegal", "bad", 250)], [file(10, a)]);
		expect(open.files.get(10)).toEqual({ count: 3, types: ["nudity", "illegal"], texts: ["again", "bad"], since: 200 });
	});

	it("count the copies of a file as one, banned when any of them is", () => {
		expect([...matchReports([named(1, a)], [file(10, a), file(12, a), file(11, a)]).files.keys()]).toEqual([12]);
		expect(matchReports([named(1, a)], [file(10, a, true), file(12, a)]).files.size).toBe(0);
	});

	it("about nudity are answered by the NSFW mark, the others are not", () => {
		const marked = file(10, a, false, a, true);
		expect(matchReports([named(1, a, "nudity")], [marked]).files.size).toBe(0);
		expect(matchReports([named(1, a, "nudity")], [file(10, a)]).files.size).toBe(1);
		expect(matchReports([named(1, a, "nudity"), named(2, a, "illegal")], [marked]).files.get(10)?.types).toEqual(["illegal"]);
	});

	it("know every file a report waits for", () => {
		expect([...matchReports([named(1, a), named(1, b)], [file(10, a), file(11, b)]).reports.get(1) as Set<number>]).toEqual([10, 11]);
	});

	it("read their type as the relay stores it", () => {
		expect(typeOf('["csam"]')).toBe("csam");
		expect(typeOf("spam")).toBe("spam");
		expect(typeOf(null)).toBe("other");
	});
});
