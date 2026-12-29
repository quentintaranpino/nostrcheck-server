import { describe, expect, it } from "vitest";
import { untilText } from "../src/client/lib/until.js";

describe("Until when something waits", () => {
	it("says the day too, so 12:02 tomorrow isn't taken for today", () => {
		const now = new Date(2026, 11, 30, 12, 2).getTime(), hour = 60 * 60 * 1000;
		expect(untilText(now + hour, now)).toBe("today at 13:02");
		expect(untilText(now + 24 * hour, now)).toBe("tomorrow at 12:02");
		expect(untilText(now + 48 * hour, now)).toBe("1 January at 12:02");
	});
});
