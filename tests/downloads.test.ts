import { describe, expect, it } from "vitest";
import { isDownload } from "../src/lib/downloads.js";

describe("what counts as a download", () => {
	it("counts the whole file, or a video from its start", () => {
		expect(isDownload("GET")).toBe(true);
		expect(isDownload("GET", "bytes=0-")).toBe(true);
		expect(isDownload("GET", "bytes=0-1048575")).toBe(true);
	});
	it("leaves out the rest of a video and a player's first look", () => {
		expect(isDownload("GET", "bytes=1048576-")).toBe(false);
		expect(isDownload("GET", "bytes=0-1")).toBe(false);
		expect(isDownload("GET", "bytes=-500")).toBe(false);
	});
	it("leaves out HEAD and this site's own pages, not the other sites", () => {
		expect(isDownload("HEAD")).toBe(false);
		expect(isDownload("GET", undefined, "same-origin")).toBe(false);
		expect(isDownload("GET", undefined, "same-site")).toBe(false);
		expect(isDownload("GET", undefined, "cross-site")).toBe(true);
		expect(isDownload("GET", undefined, "none")).toBe(true);
	});
});
