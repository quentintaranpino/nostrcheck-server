import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));

import { safeJSONParse } from "../src/lib/utils.js";

describe("safeJSONParse", () => {

	it("parses text, and falls back when it is broken", () => {
		expect(safeJSONParse('[["p","abc"]]', [])).toEqual([["p", "abc"]]);
		expect(safeJSONParse("{", ["default"])).toEqual(["default"]);
	});

	// mysql2 3.27 with MariaDB returns JSON columns parsed: the tags of every event were lost.
	it("takes what a driver already parsed as it is", () => {
		const tags = [["p", "abc"], ["d", ""]];
		expect(safeJSONParse(tags as unknown as string, [])).toEqual(tags);
		expect(safeJSONParse({ language: ["en"] } as unknown as string, undefined as any)).toEqual({ language: ["en"] });
	});
});
