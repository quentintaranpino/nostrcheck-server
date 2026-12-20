import { describe, it, expect } from "vitest";
import { applyField, counterParts, isRetryable, kindOf, matchesStatus, monthRange, previousOf, queryOf, spentLabel, toRow, trackPending, undoSteps } from "../src/client/lib/mod-queue.js";
import type { ModFilters } from "../src/client/lib/mod-queue.js";

// The rules of the moderation queue (src/client/lib/mod-queue.ts). No server needed.

const file = (over: Record<string, unknown> = {}) => toRow({ id: "7", pubkey: "ab", filename: "f.webp", mimetype: "image/webp", filesize: "1200", checked: "0", active: 1, visibility: "1", nsfw: 0, banned: 0, date: "2026-07-01 10:00", ...over });

describe("mod-queue: rows", () => {

	it("reads the row the server sends, numbers as numbers", () => {
		const row = file({ username: null, notification: { id: "12", status: "failed", attempts: 3, lasterror: "timeout" } });
		expect(row.id).toBe(7);
		expect(row.filesize).toBe(1200);
		expect(row.checked).toBe(0);
		expect(row.visibility).toBe(1);
		expect(row.username).toBe("");
		expect(row.notification).toEqual({ id: 12, status: "failed", attempts: 3, lasterror: "timeout" });
		expect(file({ notification: { id: 0, status: "" } }).notification).toBeNull();
	});

	it("tells what a file can be shown as", () => {
		expect(kindOf("image/png")).toBe("image");
		expect(kindOf("video/mp4")).toBe("video");
		expect(kindOf("audio/mpeg")).toBe("audio");
		expect(kindOf("application/json")).toBe("other");
		expect(kindOf("")).toBe("other");
	});

	it("only retries a notification that is known, not sent and has a record", () => {
		expect(isRetryable(file())).toBe(false);
		expect(isRetryable(file({ notification: { id: 5, status: "sent" } }))).toBe(false);
		expect(isRetryable(file({ notification: { id: 0, status: "failed" } }))).toBe(false);
		expect(isRetryable(file({ notification: { id: 5, status: "failed" } }))).toBe(true);
		expect(isRetryable(file({ notification: { id: 5, status: "pending" } }))).toBe(true);
	});
});

describe("mod-queue: buckets", () => {

	it("matches the buckets of mediaModerationWhere", () => {
		const pending = file();
		const checked = file({ checked: 1 });
		const nsfw = file({ checked: 1, nsfw: 1 });
		const banned = file({ banned: 1 });
		const off = file({ active: 0 });
		expect(matchesStatus(pending, "pending")).toBe(true);
		expect(matchesStatus(checked, "pending")).toBe(false);
		// A banned file is no longer pending, even unchecked.
		expect(matchesStatus(banned, "pending")).toBe(false);
		// "checked" still holds the NSFW ones; "safe" does not.
		expect(matchesStatus(nsfw, "checked")).toBe(true);
		expect(matchesStatus(nsfw, "safe")).toBe(false);
		expect(matchesStatus(checked, "safe")).toBe(true);
		expect(matchesStatus(nsfw, "nsfw")).toBe(true);
		expect(matchesStatus(off, "inactive")).toBe(true);
		expect(matchesStatus(off, "active")).toBe(false);
		expect(matchesStatus(banned, "banned")).toBe(true);
		expect(matchesStatus(banned, "all")).toBe(true);
	});
});

describe("mod-queue: actions and undo", () => {

	it("marking NSFW also marks checked, and leaves the given row alone", () => {
		const before = file();
		const after = applyField(before, "nsfw", 1);
		expect(after.nsfw).toBe(1);
		expect(after.checked).toBe(1);
		expect(before.nsfw).toBe(0);
		expect(applyField(before, "active", 0).active).toBe(0);
	});

	it("keeps what undo has to write back", () => {
		expect(previousOf(file(), "nsfw")).toEqual({ nsfw: 0, checked: 0 });
		expect(previousOf(file({ checked: 1 }), "checked")).toEqual({ checked: 1 });
		expect(previousOf(file(), "banned")).toEqual({ banned: 0 });
	});

	it("undoes NSFW before checked", () => {
		expect(undoSteps({ checked: 0, nsfw: 0 })).toEqual([["nsfw", 0], ["checked", 0]]);
		expect(undoSteps({ banned: 0 })).toEqual([["banned", 0]]);
		expect(undoSteps({ visibility: 1, active: 1 })).toEqual([["active", 1], ["visibility", 1]]);
		expect(undoSteps({})).toEqual([]);
	});

	it("says what was done, in either direction", () => {
		expect(spentLabel("checked", 1)).toBe("marked checked");
		expect(spentLabel("checked", 0)).toBe("back to pending");
		expect(spentLabel("active", 1)).toBe("activated");
		expect(spentLabel("active", 0)).toBe("deactivated");
		expect(spentLabel("banned", 1)).toBe("banned");
		expect(spentLabel("nsfw", 0)).toBe("NSFW removed");
		expect(spentLabel("visibility", 0)).toBe("hidden");
	});

	it("follows the pending count of the server", () => {
		const pending = { total: 10, visual: 8 };
		const row = file();
		expect(trackPending(pending, row, applyField(row, "checked", 1))).toEqual({ total: 9, visual: 7 });
		expect(trackPending(pending, row, applyField(row, "banned", 1))).toEqual({ total: 9, visual: 7 });
		expect(trackPending(pending, row, applyField(row, "active", 0))).toBe(pending);
		const text = file({ mimetype: "text/plain" });
		expect(trackPending(pending, text, applyField(text, "checked", 1))).toEqual({ total: 9, visual: 8 });
		expect(trackPending(pending, applyField(row, "checked", 1), row)).toEqual({ total: 11, visual: 9 });
		expect(trackPending({ total: 0, visual: 0 }, row, applyField(row, "checked", 1))).toEqual({ total: 0, visual: 0 });
		expect(trackPending(null, row, applyField(row, "checked", 1))).toBeNull();
	});
});

describe("mod-queue: filters and counters", () => {

	const filters: ModFilters = { status: "pending", mimetype: "visual", category: "CSAM", pubkey: "", since: "", until: "" };

	it("one month box is that month, two are a range in either order", () => {
		expect(monthRange("", "")).toEqual({ since: "", until: "" });
		expect(monthRange("2026-02", "")).toEqual({ since: "2026-02-01", until: "2026-02-28" });
		expect(monthRange("2024-02", "")).toEqual({ since: "2024-02-01", until: "2024-02-29" });
		expect(monthRange("2026-03", "2026-07")).toEqual({ since: "2026-03-01", until: "2026-07-31" });
		expect(monthRange("2026-07", "2026-03")).toEqual({ since: "2026-03-01", until: "2026-07-31" });
	});

	it("builds the query of the endpoint; the category only counts for banned files", () => {
		expect(queryOf(filters, { limit: "60" })).toBe("status=pending&limit=60&mimetype=visual");
		expect(queryOf({ ...filters, status: "banned", mimetype: "", pubkey: "ab", since: "2026-01-01", until: "2026-01-31" }, { limit: "60", cursor: "900" })).toBe("status=banned&limit=60&cursor=900&category=CSAM&pubkey=ab&since=2026-01-01&until=2026-01-31");
	});

	it("writes the counter line", () => {
		expect(counterParts("pending", { total: 1200, visual: 900 }, 900, 60, 0)).toEqual(["1,200 pending on the server", "900 of them image or video", "900 in this filter", "60 loaded"]);
		expect(counterParts("pending", { total: 50, visual: 50 }, 50, 48, 2)).toEqual(["50 pending on the server", "48 loaded", "2 done here"]);
		expect(counterParts("banned", null, 7, 7, 0)).toEqual(["7 banned", "7 loaded"]);
		expect(counterParts("all", null, 7, 7, 0)).toEqual(["7 files", "7 loaded"]);
		expect(counterParts("all", null, null, 0, 0)).toEqual(["0 loaded"]);
	});
});
