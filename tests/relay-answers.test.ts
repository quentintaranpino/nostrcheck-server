import { describe, expect, it } from "vitest";
import { keepAnswer, keptAnswers } from "../src/lib/relay/answers.js";

const MINUTE = 60 * 1000;
const answer = (id: string, to: string, kind = 24133, content = "x") => ({ id, kind, content, pubkey: "b", created_at: 1000, tags: [["p", to]], sig: "" });
const ids = (to: string, now: number, more = {}) => keptAnswers([{ kinds: [24133], "#p": [to], ...more }], now).map(event => event.id);

describe("the answers of a bunker", () => {
	it("wait some minutes for who they are for", () => {
		keepAnswer("0:1", answer("1", "ana"), 0);
		keepAnswer("0:2", answer("2", "ben"), 0);
		keepAnswer("0:3", answer("3", "ana", 20001), 0);
		expect(ids("ana", MINUTE)).toEqual(["1"]);
		expect(ids("ana", 5 * MINUTE)).toEqual([]);
	});
	it("aren't for who only wants new ones, or asks for everybody's", () => {
		keepAnswer("0:4", answer("4", "ana"), 10 * MINUTE);
		expect(ids("ana", 10 * MINUTE, { limit: 0 })).toEqual([]);
		expect(keptAnswers([{ kinds: [24133] }, { "#p": ["ana"] }], 10 * MINUTE)).toEqual([]);
		expect(ids("ana", 10 * MINUTE, { since: 1001 })).toEqual([]);
	});
	it("is one for the same event on two relays", () => {
		keepAnswer("2:4", answer("4", "ana"), 10 * MINUTE);
		expect(ids("ana", 10 * MINUTE)).toEqual(["4"]);
	});
	it("lets the oldest go when there are too many", () => {
		const big = "x".repeat(1024 * 1024);
		for (let i = 0; i < 40; i++) keepAnswer(`0:big${i}`, answer(`big${i}`, "eva", 24133, big), 20 * MINUTE);
		const left = ids("eva", 20 * MINUTE);
		expect(left.length).toBeLessThan(20);
		expect(left.at(-1)).toBe("big39");
	});
});
