import { describe as group, expect, it } from "vitest";
import { describe } from "../src/client/lib/identity.js";

const event = (kind: number, tags: string[][], content = "") => ({ id: "1", pubkey: "a", sig: "", created_at: 1, kind, tags, content });

group("Your identity", () => {
	it("says so when the relays did not answer, instead of that there is nothing", () => {
		expect(describe("relay", undefined, false, "wss://relay.ours.com")).toEqual({ value: "Your relays did not answer", note: "Ours is relay.ours.com", ours: false });
		expect(describe("relay", undefined, true, "wss://relay.ours.com").value).toBe("No list yet");
		expect(describe("address", undefined, true, "")).toEqual({ value: "None on your profile", note: "", ours: false });
	});
	it("offers the address they have here only when the profile has another", () => {
		expect(describe("address", event(0, [], '{"nip05":"Ana@ours.com"}'), true, "ana@ours.com")).toEqual({ value: "Ana@ours.com", note: "", ours: true });
		expect(describe("address", event(0, [], '{"nip05":"ana@other.com"}'), true, "ana@ours.com")).toEqual({ value: "ana@other.com", note: "Yours here is ana@ours.com", ours: false });
	});
	it("counts lists and knows this server by any of its names", () => {
		expect(describe("relay", event(10002, [["r", "wss://ours.com/"], ["r", "wss://b.com", "read"]]), true, "wss://relay.ours.com")).toEqual({ value: "2 relays", note: "Ours is one of them", ours: true });
		expect(describe("blossom", event(10063, [["server", "https://cdn.ours.com"]]), true, "https://cdn.ours.com")).toEqual({ value: "1 server", note: "Apps upload to cdn.ours.com", ours: true });
		expect(describe("blossom", event(10063, [["server", "https://b.com"], ["server", "https://cdn.ours.com"]]), true, "https://cdn.ours.com").note).toBe("Apps upload to b.com. Ours is one of them");
	});
});
