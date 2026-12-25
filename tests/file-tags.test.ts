import { describe, expect, it } from "vitest";
import { cleanTag, cleanTags, TAG_MAX, TAGS_PER_FILE } from "../src/lib/filetags.js";

describe("file tags", () => {
	it("keeps one spelling of each tag", () => {
		expect(cleanTag("  #Holidays   2026 ")).toBe("holidays 2026");
		expect(cleanTag("CANCIO\u0301N")).toBe("canción");
		expect(cleanTag("a\u0000b\nc")).toBe("a b c");
		expect(cleanTag("##")).toBe("");
		expect(cleanTag({ tag: "x" })).toBe("");
		expect([...cleanTag("é".repeat(100))].length).toBe(TAG_MAX);
	});
	it("reads a list or a comma separated text, without repeats", () => {
		expect(cleanTags("cats, Cats,,#dogs")).toEqual(["cats", "dogs"]);
		expect(cleanTags(["one", 2, null, "two"])).toEqual(["one", "two"]);
		expect(cleanTags(undefined)).toEqual([]);
		expect(cleanTags(Array.from({ length: 50 }, (_, i) => `t${i}`)).length).toBe(TAGS_PER_FILE);
	});
});
