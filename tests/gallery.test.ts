import { describe, expect, test } from "vitest";
import { beside, hourOf, layFiles, ratioOf, shownRatio, viewOf } from "../src/client/lib/gallery/layout.js";
import type { Kind } from "../src/client/lib/gallery/layout.js";
import { hoursLabel } from "../src/client/lib/gallery/where.js";
import { blurColor } from "../src/lib/frontend/blur-color.js";

const shapes = ["1920x1080", "1080x1920", "800x800", "", "4000x500", "1170x2532", "1024x768", "undefinedxundefined"];
const ratios = Array.from({ length: 400 }, (_, i) => ratioOf(shapes[(i * 7 + (i >> 3)) % shapes.length]));

const hours = ratios.map((_, i) => 500000 - Math.floor(i / 23) - (i > 200 ? 30 : 0));
const sizes = [[1280, 190, 4], [360, 112, 3], [90, 112, 3]];
const kinds: Kind[] = ["rows", "grid", "columns"];
const cases = kinds.flatMap(kind => sizes.flatMap(([width, size, gap]) => [null, hours].map(times => ({ kind, width, size, gap, times, lines: times ? "with hours" : "without hours" }))));

describe("gallery: where the files go", () => {

	test("keeps the shape of a file, within limits, and takes a square when it isn't known", () => {
		expect(ratioOf("1920x1080")).toBe(1.778);
		expect(ratioOf("4000x500")).toBe(2);
		expect(ratioOf("300x3000")).toBe(0.5);
		for (const dim of ["", "0x0", "undefinedxundefined", "NaNxNaN"]) expect(ratioOf(dim)).toBe(1);
		expect(["rows", "grid", "columns"].map(kind => shownRatio(kind as Kind, 0.5))).toEqual([0.75, 1, 0.5]);
	});

	test.each(cases)("$kind, $width px, $lines: every file once, in order and inside", ({ kind, width, size, gap, times }) => {
		const { boxes, heads, height, tallest } = layFiles(ratios, times, { kind, width, size, gap, head: 40 });
		expect(boxes.length).toBe(ratios.length);
		for (const [i, box] of boxes.entries()) {
			expect(box.x).toBeGreaterThanOrEqual(0);
			expect(box.x + box.w).toBeLessThanOrEqual(width + 0.001);
			expect(box.y + box.h).toBeLessThanOrEqual(height + 0.001);
			expect(box.h).toBeLessThanOrEqual(tallest);
			expect(box.w / box.h).toBeCloseTo(shownRatio(kind, ratios[i]), 2);
			if (i) expect(box.y).toBeGreaterThanOrEqual(boxes[i - 1].y - 0.001);
			for (const other of boxes.slice(Math.max(0, i - 40), i)) {
				const apart = box.x >= other.x + other.w - 0.001 || other.x >= box.x + box.w - 0.001 || box.y >= other.y + other.h - 0.001;
				expect(apart).toBe(true);
			}
		}
		expect(heads.length > 0).toBe(times != null);
		let next = 0;
		for (const [i, head] of heads.entries()) {
			expect(head.from).toBe(next);
			next = head.to;
			expect(boxes[head.from].y).toBeCloseTo(head.y + 40, 3);
			if (i) {
				expect(hours[head.from]).not.toBe(hours[head.from - 1]);
				for (const box of boxes.slice(heads[i - 1].from, head.from)) expect(box.y + box.h).toBeLessThanOrEqual(head.y);
			}
		}
		if (times) expect(next).toBe(ratios.length);
	});

	test.each([null, hours])("rows reach the edge, the last of each hour too", times => {
		const { boxes } = layFiles(ratios, times, { kind: "rows", width: 1280, size: 190, gap: 4, head: 40 });
		for (let i = 1; i < boxes.length; i++) if (boxes[i].y > boxes[i - 1].y) expect(boxes[i - 1].x + boxes[i - 1].w).toBeCloseTo(1280, 3);
		for (const { h } of boxes) { expect(h).toBeGreaterThan(110); expect(h).toBeLessThan(380); }
	});

	test.each(kinds)("draws what is on screen wherever the scroll is, in %s", kind => {
		const layout = layFiles(ratios, hours, { kind, width: 1280, size: 190, gap: 4, head: 40 });
		for (const top of [300, 0, -1, -2500, -layout.height + 200, -layout.height - 500]) {
			const view = viewOf(layout, top, 900);
			for (const [i, { y, h }] of layout.boxes.entries()) {
				if (top + y + h <= 0 || top + y >= 900) continue;
				expect(view.from).toBeLessThanOrEqual(i);
				expect(view.to).toBeGreaterThan(i);
				expect(view.seenFrom).toBeLessThanOrEqual(i);
				expect(view.seenTo).toBeGreaterThan(i);
			}
			expect(view.to - view.from).toBeLessThan(130);
		}
		expect(viewOf(layout, 0, 900).nearEnd).toBe(false);
		expect(viewOf(layout, 0, layout.height).nearEnd).toBe(true);
		expect(viewOf(layFiles([], hours, { kind, width: 1280, size: 190, gap: 4, head: 40 }), 0, 900)).toMatchObject({ from: 0, to: 0, nearEnd: true });
	});

	test.each(kinds)("the arrows go down to the last files and back up, in %s", kind => {
		const { boxes } = layFiles(ratios, hours, { kind, width: 1280, size: 190, gap: 4, head: 40 });
		let at = 3;
		for (let steps = 0; steps < 500; steps++) {
			const to = beside(boxes, at, 1);
			if (to == at) break;
			expect(boxes[to].y).toBeGreaterThan(boxes[at].y);
			at = to;
		}
		expect(at).toBeGreaterThan(ratios.length - 15);
		for (let steps = 0; steps < 500 && beside(boxes, at, -1) != at; steps++) at = beside(boxes, at, -1);
		expect(boxes[at].y).toBe(boxes[0].y);
	});
});

test("the line above some files says when they are from", () => {
	const now = new Date(2026, 11, 27, 18, 30);
	const at = (day: number, hour: number, minute = 0): number => new Date(2026, 11, day, hour, minute).getTime() / 1000;
	expect(hoursLabel(at(27, 16, 50), at(27, 16, 2), now)).toBe("Today, 16:00");
	expect(hoursLabel(at(27, 16), at(27, 9), now)).toBe("Today, 09:00 to 16:00");
	expect(hoursLabel(at(27, 1), at(26, 22), now)).toBe("Yesterday to Today");
	expect(hoursLabel(at(6, 1), at(6, 1), now)).toBe("6 December, 01:00");
	expect(hourOf(at(27, 16, 59))).toBe(hourOf(at(27, 16)));
	expect(hourOf(at(27, 17))).toBe(hourOf(at(27, 16)) + 1);
});

test("the average colour of a blurhash, or nothing", () => {
	expect(blurColor("LEHV6nWB2yk8pyo0adR*.7kCMdnj")).toMatch(/^#[0-9a-f]{6}$/);
	expect(blurColor("L00000fQfQfQfQfQfQfQfQfQfQfQ")).toBe("#000000");
	for (const bad of [null, "", "abc", '"><img', "L~~~~~"]) expect(blurColor(bad)).toBe("");
});
