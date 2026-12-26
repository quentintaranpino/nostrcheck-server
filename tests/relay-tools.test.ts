import { describe, expect, test } from "vitest";
import { readFilter, relayUrl } from "../src/client/lib/relay-tools.js";

describe("what the tools page recognises", () => {
	test("a relay address", () => {
		expect(relayUrl(" wss://Relay.Damus.io/ ")).toBe("wss://relay.damus.io");
		expect(relayUrl("ws://localhost:3000/relay")).toBe("ws://localhost:3000/relay");
		for (const bad of ["https://relay.damus.io", "relay.damus.io", "wss://", "wss://a b", ""]) expect(relayUrl(bad)).toBe("");
	});

	test("a filter, alone or in its message", () => {
		expect(readFilter('{"kinds":[1],"#p":["a"],"limit":5}')).toEqual({ kinds: [1], "#p": ["a"], limit: 5 });
		expect(readFilter('["REQ","x",{"ids":["a"]}]')).toEqual({ ids: ["a"] });
	});

	test("an event, or anything else, isn't one", () => {
		for (const other of ['{"id":"a","pubkey":"b","kind":1}', "{}", "[]", "1", "null", "{", '["EVENT","x",{"ids":["a"]}]']) expect(readFilter(other)).toBeNull();
	});
});
