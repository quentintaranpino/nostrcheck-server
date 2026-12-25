import { describe, expect, it } from "vitest";
import { fileSearch } from "../src/lib/filesearch.js";
import { applyPatch, emptyFilter, filterChips, filterQuery, readFilter, removePatch, suggest } from "../src/client/lib/file-search.js";

const now = new Date(2026, 11, 25);
const facets = { tags: [{ tag: "beach", files: 3 }, { tag: "long beach", files: 9 }, { tag: "work", files: 2 }], formats: [{ format: "jpeg", files: 5 }, { format: "png", files: 1 }] };
const labels = (text: string): string[] => suggest(text, facets, emptyFilter(), now).map(s => `${s.group}: ${s.label}`);

describe("file search", () => {
	it("always keeps to the key's own files and sends values as parameters", () => {
		const search = fileSearch("k", { q: "be_ach 50%", tag: "a' OR 1=1", type: "png,image", sort: "date; DROP" });
		expect(search.where.startsWith("pubkey = ? AND active = '1'")).toBe(true);
		expect(search.where).not.toContain("1=1");
		expect(search.params[0]).toBe("k");
		expect(search.params).toContain("%be\\_ach%");
		expect(search.params).toContain("a' or 1=1");
		expect(search.params).toContain("%/png");
		expect(search.sort).toBe("date");
		expect((search.where.match(/\?/g) || []).length).toBe(search.params.length);
	});
	it("ignores what it doesn't know", () => {
		const plain = fileSearch("k", {}).where;
		expect(fileSearch("k", { is: "constructor", shape: "round", from: "2026-02-31", min: "-1", max: "lots", q: ["x"], type: "%" }).where).toBe(plain);
	});
	it("suggests filters for what is typed", () => {
		expect(labels("beach")).toEqual(["Tag: beach", "Tag: long beach"]);
		expect(labels("photos")).toEqual(["Type: Images"]);
		expect(labels("jpg")).toEqual(["Format: JPEG"]);
		expect(labels("2025")).toEqual(["Uploaded: 2025"]);
		expect(labels("dec")).toEqual(["Uploaded: December 2026"]);
		expect(labels("feb 2024")).toEqual(["Uploaded: February 2024"]);
		expect(labels("5 mb")).toEqual(["Size: Over 5 MB", "Size: Under 5 MB"]);
		expect(labels("<5mb")).toEqual(["Size: Under 5 MB"]);
		expect(labels("tag:w")).toEqual(["Tag: work"]);
		expect(labels("#wo")).toEqual(["Tag: work"]);
		expect(labels("vertical")).toEqual(["Shape: Portrait"]);
		expect(labels("")).toEqual([]);
	});
	it("goes to the URL and back, and each chip takes its filter away", () => {
		const filter = emptyFilter();
		applyPatch(filter, { tag: "work" });
		applyPatch(filter, { from: "2025-01-01", to: "2025-12-31" });
		applyPatch(filter, { min: "5242880", max: "" });
		expect(filterChips(filter).map(c => c.label)).toEqual(["#work", "2025", "Over 5 MB"]);
		expect(readFilter(new URLSearchParams(filterQuery(filter)))).toEqual(filter);
		for (const chip of filterChips(filter)) removePatch(filter, chip.patch);
		expect(filter).toEqual(emptyFilter());
	});
});
