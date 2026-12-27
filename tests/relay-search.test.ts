import { describe, expect, it } from "vitest";
import { parseSearch, searchScore } from "../src/lib/relay/search.js";

describe("NIP-50 searches", () => {
	it("leaves out the extensions it doesn't support", () => {
		expect(parseSearch("Bitcoin include:spam")).toEqual({ text: "bitcoin", language: "" });
		expect(parseSearch("nsfw:false domain:x.com sats  y sats language:ES")).toEqual({ text: "sats  y sats", language: "es" });
		for (const nothing of ["", "  ", "include:spam", undefined, 7]) expect(parseSearch(nothing)).toBeNull();
	});
	it("takes any other colon as text", () => {
		for (const text of ["https://nostrcheck.me", "nostr:npub1abc", "nota: hola", "http://a.com:80/x", "mydomain:x"]) expect(parseSearch(text)).toEqual({ text, language: "" });
	});
	it("asks for the text and the language", () => {
		const both = parseSearch("hola language:es")!;
		expect(searchScore(both, "Y Hola", { language: ["es"] })).toBe(2);
		expect(searchScore(both, "Hola", { language: "en" })).toBe(-1);
		expect(searchScore(both, "Hola")).toBe(-1);
		expect(searchScore(parseSearch("language:es")!, "x", { language: "es" })).toBe(0);
	});
});
