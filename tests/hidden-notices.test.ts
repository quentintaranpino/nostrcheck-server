import { describe, expect, it } from "vitest";
import { isHidden } from "../src/client/lib/hidden-notices.js";

describe("a notice that was dismissed", () => {
	const seen = { "top-uploader": { at: 1000, href: "/dashboard/files?search=a", main: "1,134" } };
	const notice = { key: "top-uploader", href: "/dashboard/files?search=a", main: "1,150" };
	it("stays away for a day", () => {
		expect(isHidden(seen, notice, 2000)).toBe(true);
		expect(isHidden(seen, notice, 1000 + 25 * 3600 * 1000)).toBe(false);
	});
	it("comes back for another key or a much bigger number", () => {
		expect(isHidden(seen, { ...notice, href: "/dashboard/files?search=b" }, 2000)).toBe(false);
		expect(isHidden(seen, { ...notice, main: "2,000" }, 2000)).toBe(false);
		expect(isHidden({}, notice, 2000)).toBe(false);
	});
});
