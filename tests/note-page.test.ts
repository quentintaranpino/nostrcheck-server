import { describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, nip19, verifyEvent } from "nostr-tools";

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../src/lib/config/core.js", () => ({ isOwnHost: (host: string) => host.endsWith("nostrcheck.me") }));
vi.mock("../src/lib/security/urls.js", () => ({ isPublicUrl: async () => true }));

import { findEvent, isEventValid, isSignatureValid, relaysPool, signaturesReady } from "../src/lib/nostr/core.js";
import { parseEventLink } from "../src/lib/nostr/NIP19.js";

const key = generateSecretKey();
const now = Math.floor(Date.now() / 1000);
const note = (content: string, tags: string[][] = []) => JSON.parse(JSON.stringify(finalizeEvent({ kind: 1, created_at: now, tags, content }, key)));

describe("signatures", () => {
	it("are checked by the fast library", async () => {
		expect(await signaturesReady).toBe(true);
	});

	it("give the same answer as nostr-tools, right or wrong", () => {
		const texts = ["", "hello", "日本語 🫡", "line\nline\ttab \"quotes\" \\ \u0001 \u007f \u2028", "\ud800 alone", "x".repeat(300000)];
		for (const text of texts) {
			const good = note(text, [["t", text.slice(0, 50)]]);
			const wrong = [
				{ ...good, content: text + "!" },
				{ ...good, id: "0".repeat(64) },
				{ ...good, sig: "0".repeat(128) },
				{ ...good, sig: good.sig.slice(2) },
				{ ...good, sig: "zz" + good.sig.slice(2) },
				{ ...good, pubkey: "f".repeat(64) },
				{ ...good, created_at: good.created_at + 1 },
				{ ...good, tags: [...good.tags, ["p"]] },
			];
			expect(isSignatureValid({ ...good })).toBe(true);
			for (const event of wrong) {
				expect(verifyEvent({ ...event })).toBe(false);
				expect(isSignatureValid({ ...event })).toBe(false);
			}
		}
		// A signature that begins with zeros, with letters that are not hex in their place.
		let zeros = note("0");
		for (let i = 1; !zeros.sig.startsWith("0"); i++) zeros = note(String(i));
		expect(isSignatureValid({ ...zeros })).toBe(true);
		expect(isSignatureValid({ ...zeros, sig: "z" + zeros.sig.slice(1) })).toBe(false);
		// Still right after all the wrong ones.
		expect(isSignatureValid(note("again"))).toBe(true);
	});

	it("say what is wrong with an event", async () => {
		const good = note("hello");
		expect((await isEventValid({ ...good })).status).toBe("success");
		expect((await isEventValid({ ...good, content: "other" })).message).toBe("Event hash is not valid");
		expect((await isEventValid({ ...good, sig: "0".repeat(128) })).message).toBe("Event signature is not valid");
	});
});

describe("the link of a note", () => {
	const id = "a".repeat(64);
	it("is read however it is written", () => {
		expect(parseEventLink(id)?.filter).toEqual({ ids: [id] });
		expect(parseEventLink("nostr:" + nip19.noteEncode(id))?.filter).toEqual({ ids: [id] });
		expect(parseEventLink(nip19.neventEncode({ id, relays: ["wss://nos.lol"] }))).toEqual({ filter: { ids: [id] }, relays: ["wss://nos.lol"] });
		expect(parseEventLink(nip19.naddrEncode({ kind: 30023, pubkey: id, identifier: "Post" }))?.filter).toEqual({ kinds: [30023], authors: [id], "#d": ["Post"] });
	});

	it("is nothing else", () => {
		for (const link of ["", "hello", "note1xyz", nip19.npubEncode(id), "../../etc"]) expect(parseEventLink(link)).toBeNull();
	});
});

describe("a note of another relay", () => {
	it("is asked to the relays of the link and the large ones, never to this server's", async () => {
		const event = note("far");
		const ask = vi.spyOn(relaysPool, "subscribeMany").mockImplementation((_relays, _filter, params) => {
			setTimeout(() => params.onevent?.(event), 5);
			return { close: () => undefined } as ReturnType<typeof relaysPool.subscribeMany>;
		});
		expect(await findEvent({ ids: [event.id] }, ["wss://relay.nostrcheck.me", "ws://plain.example", "wss://one.example"])).toBe(event);
		const asked = ask.mock.calls[0][0];
		expect(asked[0]).toBe("wss://one.example");
		expect(asked).toContain("wss://nos.lol");
		expect(asked.some(url => url.includes("nostrcheck.me") || url.startsWith("ws:"))).toBe(false);
		ask.mockRestore();
	});

	it("is null when nobody has it", async () => {
		const ask = vi.spyOn(relaysPool, "subscribeMany").mockImplementation((_relays, _filter, params) => {
			setTimeout(() => params.oneose?.(), 5);
			return { close: () => undefined } as ReturnType<typeof relaysPool.subscribeMany>;
		});
		expect(await findEvent({ ids: ["b".repeat(64)] })).toBeNull();
		ask.mockRestore();
	});
});
