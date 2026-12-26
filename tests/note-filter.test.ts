import { describe, expect, it } from "vitest";
import { createNoteFilter } from "../src/lib/frontend/notefilter.js";

describe("notes hidden from the public pages", () => {

	const tags = (...list: string[][]): string => JSON.stringify(list);

	it("by hashtag, in the tags or in the text, in any case", () => {
		const shown = createNoteFilter(["#NSFW", " bots ", ""], false);
		expect(shown({ content: "hello", tags: tags(["t", "nostr"]) })).toBe(true);
		expect(shown({ content: "hello", tags: tags(["t", "nsfw"]) })).toBe(false);
		expect(shown({ content: "hello #Nsfw", tags: "[]" })).toBe(false);
		expect(shown({ content: "robots and #bots", tags: "[]" })).toBe(false);
		// Only whole hashtags.
		expect(shown({ content: "#nsfwish about bots", tags: tags(["t", "bot"]) })).toBe(true);
		expect(shown({ content: null, tags: "broken" })).toBe(true);
	});

	it("by content warning, only when asked to", () => {
		const note = { content: "x", tags: tags(["content-warning", ""]) };
		expect(createNoteFilter([], true)(note)).toBe(false);
		expect(createNoteFilter([], false)(note)).toBe(true);
		expect(createNoteFilter(undefined, false)(note)).toBe(true);
	});
});
