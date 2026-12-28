import { verifyEvent } from "nostr-tools/pure";
import { decrypt } from "nostr-tools/nip49";
import { describe, expect, it } from "vitest";
import { firstLists, firstProfile, keyFromNsec, makeKey } from "../src/client/lib/new-key.js";

describe("a key made while registering", () => {
	it("signs with itself, and comes back from its nsec", () => {
		const key = makeKey();
		const event = key.sign(firstProfile("marta", "marta@nc.test"));
		expect(verifyEvent(event as Parameters<typeof verifyEvent>[0])).toBe(true);
		expect(event.pubkey).toBe(key.pubkey);
		expect(JSON.parse(event.content)).toEqual({ name: "marta", nip05: "marta@nc.test" });
		expect(keyFromNsec(key.nsec())?.pubkey).toBe(key.pubkey);
	});

	it("keeps the address out of the profile until it works", () => {
		expect(JSON.parse(firstProfile("marta", "").content)).toEqual({ name: "marta" });
	});

	it("reads nothing but a private key", () => {
		expect(keyFromNsec(makeKey().npub)).toBeNull();
		expect(keyFromNsec("nsec1nope")).toBeNull();
	});

	it("opens the protected file with its password only", async () => {
		const key = makeKey();
		const locked = await key.protect("una clave larga");
		expect(locked.startsWith("ncryptsec1")).toBe(true);
		expect(keyFromNsec(key.nsec())?.pubkey).toBe(key.pubkey);
		expect(Buffer.from(decrypt(locked, "una clave larga")).length).toBe(32);
		expect(() => decrypt(locked, "otra")).toThrow();
	});

	it("starts its lists with the relay and the files of the server, if it has them", () => {
		const [relays, inbox, files] = firstLists("wss://relay.nc.test/", "https://cdn.nc.test");
		expect(files).toMatchObject({ kind: 10063, tags: [["server", "https://cdn.nc.test"]] });
		expect(relays.tags[0]).toEqual(["r", "wss://relay.nc.test"]);
		expect(inbox.tags[0]).toEqual(["relay", "wss://relay.nc.test"]);
		expect(inbox.tags.length).toBeLessThanOrEqual(3);
		expect(firstLists("", "")[0].tags.length).toBeGreaterThan(1);
	});
});
