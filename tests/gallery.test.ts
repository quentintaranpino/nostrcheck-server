import { describe, expect, test } from "vitest";
import { rowsToDraw } from "../src/client/lib/gallery/rows.js";
import { blurColor } from "../src/lib/frontend/blur-color.js";

const at = (scrolled: number, count: number = 100000) => rowsToDraw({ count, cols: 8, step: 230, top: -scrolled, screen: 1000 });

describe("gallery: which files are in the page", () => {
	test("at the start: what is on screen and one screen more", () => {
		const view = at(0);
		expect([view.from, view.to]).toEqual([0, 80]);
		expect(view.nearEnd).toBe(false);
	});

	test("the number of tiles doesn't grow with the scroll or the list", () => {
		for (const y of [5000, 500000, 2800000]) {
			const view = at(y);
			expect(view.to - view.from).toBeLessThanOrEqual(14 * 8);
			expect(view.from % 8).toBe(0);
			expect(view.fromRow * 230).toBeLessThanOrEqual(y);
			expect(view.to / 8 * 230).toBeGreaterThanOrEqual(y + 1000);
		}
	});

	test("the end, past the end, and an empty list", () => {
		expect(at(0, 11)).toMatchObject({ rows: 2, from: 0, to: 11, nearEnd: true });
		const past = at(9000000, 100);
		expect(past.to).toBe(100);
		expect(past.from).toBeLessThan(100);
		expect(at(0, 0)).toMatchObject({ rows: 0, from: 0, to: 0, nearEnd: true });
	});

	test("before the gallery is reached nothing is skipped", () => {
		expect(rowsToDraw({ count: 500, cols: 4, step: 150, top: 2000, screen: 800 }).from).toBe(0);
	});
});

test("the average colour of a blurhash, or nothing", () => {
	expect(blurColor("LEHV6nWB2yk8pyo0adR*.7kCMdnj")).toMatch(/^#[0-9a-f]{6}$/);
	expect(blurColor("L00000fQfQfQfQfQfQfQfQfQfQfQ")).toBe("#000000");
	for (const bad of [null, "", "abc", '"><img', "L~~~~~"]) expect(blurColor(bad)).toBe("");
});
