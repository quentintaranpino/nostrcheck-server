import { describe, expect, test } from "vitest";
import { layRows, ratioOf, rowsToDraw } from "../src/client/lib/gallery/rows.js";
import { blurColor } from "../src/lib/frontend/blur-color.js";

const shapes = ["1920x1080", "1080x1920", "800x800", "", "4000x500", "1170x2532", "1024x768", "undefinedxundefined"];
const ratios = Array.from({ length: 400 }, (_, i) => ratioOf(shapes[(i * 7 + (i >> 3)) % shapes.length]));

describe("gallery: the rows", () => {

	test("keeps the shape of a file, within limits, and takes a square when it isn't known", () => {
		expect(ratioOf("1920x1080")).toBe(1.778);
		expect(ratioOf("4000x500")).toBe(2);
		expect(ratioOf("300x3000")).toBe(0.5);
		for (const dim of ["", "0x0", "undefinedxundefined", "NaNxNaN"]) expect(ratioOf(dim)).toBe(1);
	});

	test.each([[1280, 190, 4], [360, 112, 3], [90, 112, 3]])("fills %i px with every file once and in order", (width, low, gap) => {
		const { rows, boxes, height } = layRows(ratios, width, low, gap);
		expect(boxes.length).toBe(ratios.length);
		let next = 0;
		let y = 0;
		for (const [i, row] of rows.entries()) {
			expect(row.from).toBe(next);
			expect(row.to).toBeGreaterThan(row.from);
			expect(row.y).toBeCloseTo(y, 3);
			next = row.to;
			y = row.y + row.h + gap;
			const end = boxes[row.to - 1];
			if (i < rows.length - 1) expect(end.x + end.w).toBeCloseTo(width, 3);
			else expect(end.x + end.w).toBeLessThanOrEqual(width + 0.001);
		}
		expect(next).toBe(ratios.length);
		expect(height).toBeCloseTo(y - gap, 3);
	});

	test("draws what is on screen wherever the scroll is", () => {
		const { rows, height } = layRows(ratios, 1280, 190, 4);
		for (const top of [300, 0, -1, -2500, -height + 200, -height - 500]) {
			const view = rowsToDraw({ rows, top, screen: 900, height });
			for (const row of rows) {
				if (top + row.y + row.h <= 0 || top + row.y >= 900) continue;
				expect(view.from).toBeLessThanOrEqual(row.from);
				expect(view.to).toBeGreaterThanOrEqual(row.to);
			}
			expect(view.to - view.from).toBeLessThan(110);
		}
		expect(rowsToDraw({ rows, top: 0, screen: 900, height }).nearEnd).toBe(false);
		expect(rowsToDraw({ rows, top: 0, screen: height, height }).nearEnd).toBe(true);
		expect(rowsToDraw({ rows: [], top: 0, screen: 900, height: 0 })).toMatchObject({ from: 0, to: 0, nearEnd: true });
	});
});

test("the average colour of a blurhash, or nothing", () => {
	expect(blurColor("LEHV6nWB2yk8pyo0adR*.7kCMdnj")).toMatch(/^#[0-9a-f]{6}$/);
	expect(blurColor("L00000fQfQfQfQfQfQfQfQfQfQfQ")).toBe("#000000");
	for (const bad of [null, "", "abc", '"><img', "L~~~~~"]) expect(blurColor(bad)).toBe("");
});
