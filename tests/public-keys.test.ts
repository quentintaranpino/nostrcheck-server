import { describe, expect, it, vi } from "vitest";
vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { hextoNpub, normalizePubkey, validatePubkey } from "../src/lib/nostr/NIP19.js";

const hex = "89e14be49ed0073da83b678279cd29ba5ad86cf000b6a3d1a4c3dc4aa4fdd02c";

describe("a public key is written in one way", () => {
	it("lower case hex, however it came", async () => {
		expect(await normalizePubkey(hex.toUpperCase())).toBe(hex);
		expect(await normalizePubkey(await hextoNpub(hex))).toBe(hex);
		expect(await normalizePubkey(` ${hex} `)).toBe(hex);
	});
	it("anything else is not one", async () => {
		for (const wrong of ["", null, undefined, 5, hex.slice(0, 60), `${hex}00`, "npub1abc", "z".repeat(64)]) {
			expect(await normalizePubkey(wrong)).toBe("");
			expect(await validatePubkey(wrong as string)).toBe(false);
		}
		expect(await validatePubkey(hex)).toBe(true);
	});
});
