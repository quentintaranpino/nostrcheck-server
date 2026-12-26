import { describe, expect, it } from "vitest";
import { createPicking } from "../src/client/lib/pick.js";

describe("selecting with Shift", () => {

	const keys = [1, 2, 3, 4, 5, 6, 7, 8];

	it("goes from the last one picked, both ways", () => {
		const picking = createPicking<number>();
		expect(picking.range(keys, 3)).toBeNull();
		picking.note(3, true);
		expect(picking.range(keys, 5)).toEqual([3, 4, 5]);
		expect(picking.range(keys, 2)).toEqual([2, 3, 4, 5]);
	});

	it("leaves out what was unticked by hand", () => {
		const picking = createPicking<number>();
		picking.note(1, true);
		picking.range(keys, 6);
		picking.note(4, false);
		expect(picking.range(keys, 8)).toEqual([5, 6, 7, 8]);
		// Also when a later range goes over it again.
		expect(picking.range(keys, 2)).toEqual([2, 3, 5, 6, 7, 8]);
		picking.note(4, true);
		expect(picking.range(keys, 2)).toEqual([2, 3, 4]);
	});

	it("takes the one clicked, and forgets with a new selection", () => {
		const picking = createPicking<number>();
		picking.note(5, false);
		picking.note(2, true);
		expect(picking.range(keys, 5)).toEqual([2, 3, 4, 5]);
		picking.note(4, false);
		picking.forget();
		picking.note(1, true);
		expect(picking.range(keys, 5)).toEqual([1, 2, 3, 4, 5]);
	});
});
