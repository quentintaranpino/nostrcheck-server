import { describe, expect, it } from "vitest";
import { approvalPage, readBunker } from "../src/client/lib/bunker-link.js";

const key = "a".repeat(64);

describe("the link of a bunker", () => {
	it("says its key, its relays and its secret", () => {
		expect(readBunker(` bunker://${key}?relay=wss%3A%2F%2Frelay.example.com&relay=wss://two.example.com&secret=a%2Bb `)).toEqual({ pubkey: key, relays: ["wss://relay.example.com", "wss://two.example.com"], secret: "a+b" });
		expect(readBunker(`bunker://${key.toUpperCase()}`)).toEqual({ pubkey: key, relays: [], secret: null });
	});
	it("leaves out what is not a relay, and the sixth one", () => {
		const many = Array.from({ length: 8 }, (_, i) => `relay=wss://r${i}.example.com`).join("&");
		expect(readBunker(`bunker://${key}?relay=https://example.com&relay=javascript:alert(1)&relay=wss://r0.example.com&${many}`)?.relays).toEqual([0, 1, 2, 3, 4].map(i => `wss://r${i}.example.com`));
	});
	it("is nothing else", () => {
		for (const text of ["", "nsec1abc", `nostrconnect://${key}`, "bunker://abc?relay=wss://a.b", `https://x.y/bunker://${key}`, key]) expect(readBunker(text)).toBeNull();
	});
	it("only opens web pages to approve", () => {
		expect(approvalPage("https://app.example.com/ok?id=1")).toBe("https://app.example.com/ok?id=1");
		for (const url of ["javascript:alert(1)", "http://example.com", "data:text/html,x", "no"]) expect(approvalPage(url)).toBe("");
	});
});
