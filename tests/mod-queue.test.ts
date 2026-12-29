import { describe, it, expect } from "vitest";
import { withFacet, applyField, counterParts, isRetryable, isSearchable, kindOf, noPicture, matchesFacets, matchesFilters, stateWords, startFilters as firstFilters, monthRange, PRESETS, presetOf, previousOf, queryOf, spentLabel, startFilters, toRow, trackPending, undoBatches, undoSteps, videoUrl } from "../src/client/lib/mod-queue.js";
import { mediaModerationStatusFacets } from "../src/interfaces/admin.js";
import type { ModFilters, ModStatus } from "../src/client/lib/mod-queue.js";

// The rules of the moderation queue (src/client/lib/mod-queue.ts). No server needed.

const file = (over: Record<string, unknown> = {}) => toRow({ id: "7", pubkey: "ab", filename: "f.webp", mimetype: "image/webp", filesize: "1200", checked: "0", active: 1, visibility: "1", nsfw: 0, banned: 0, date: "2026-07-01 10:00", ...over });

describe("asking for the banned files", () => {
	it("lets go of the conditions a ban breaks, and keeps the rest", () => {
		expect(withFacet({ active: "1", checked: "0", nsfw: "1", banned: "0" }, "banned", "1")).toEqual({ active: "", checked: "", nsfw: "1", banned: "1" });
		expect(withFacet({ active: "", checked: "", nsfw: "", banned: "1" }, "checked", "0")).toEqual({ active: "", checked: "0", nsfw: "", banned: "1" });
	});
});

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
		expect(noPicture(toRow({ mimetype: "video/mp4", dimensions: "0x0" }))).toContain("only sound");
		expect(noPicture(toRow({ mimetype: "video/mp4", dimensions: "1280x720" }))).toContain("this browser");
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

	const matchesStatus = (row: ReturnType<typeof file>, status: ModStatus) => matchesFacets(row, PRESETS[status]);

	it("the named filters are the ones of the server", () => {
		expect(PRESETS).toEqual(mediaModerationStatusFacets);
		expect(presetOf({ active: "1", checked: "0", nsfw: "", banned: "0" })).toBe("pending");
		expect(presetOf({ active: "0", checked: "0", nsfw: "", banned: "0" })).toBe("");
	});

	it("combines conditions", () => {
		const facets = { active: "0", checked: "", nsfw: "0", banned: "0" };
		expect(matchesFacets(file({ active: 0 }), facets)).toBe(true);
		expect(matchesFacets(file({ active: 0, nsfw: 1 }), facets)).toBe(false);
		expect(matchesFacets(file(), facets)).toBe(false);
	});

	it("starts with what the last visit left, in the shape of this page or the one before", () => {
		expect(startFilters(null)).toMatchObject({ facets: PRESETS.pending, sort: "newest", mimetype: "visual" });
		expect(startFilters('{"status":"banned","mimetype":""}')).toMatchObject({ facets: PRESETS.banned, mimetype: "" });
		expect(startFilters('{"facets":{"active":"0","checked":"","nsfw":"","banned":""},"sort":"oldest"}')).toMatchObject({ facets: PRESETS.inactive, sort: "oldest" });
		expect(startFilters('{"facets":{"active":"x"},"sort":"random"}')).toMatchObject({ facets: PRESETS.pending, sort: "newest" });
		expect(startFilters("not json").facets).toEqual(PRESETS.pending);
		expect(startFilters("null").facets).toEqual(PRESETS.pending);
	});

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
		// Nor an inactive one: nobody is served it.
		expect(matchesStatus(off, "pending")).toBe(false);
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

	it("undoes a batch in a few requests, each file to what it held", () => {
		const batch = new Map([[1, { nsfw: 0, checked: 0 }], [2, { nsfw: 0, checked: 1 }], [3, { active: 1 }]]);
		expect(undoBatches(batch)).toEqual([
			{ field: "nsfw", value: 0, ids: [1, 2] },
			{ field: "active", value: 1, ids: [3] },
			{ field: "checked", value: 0, ids: [1] },
			{ field: "checked", value: 1, ids: [2] },
		]);
		expect(undoBatches(new Map())).toEqual([]);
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
		const row = file();
		expect(trackPending(10, row, applyField(row, "checked", 1))).toBe(9);
		expect(trackPending(10, row, applyField(row, "banned", 1))).toBe(9);
		expect(trackPending(10, row, applyField(row, "active", 0))).toBe(9);
		expect(trackPending(10, row, applyField(row, "visibility", 0))).toBe(10);
		expect(trackPending(10, applyField(row, "checked", 1), row)).toBe(11);
		expect(trackPending(0, row, applyField(row, "checked", 1))).toBe(0);
		expect(trackPending(null, row, applyField(row, "checked", 1))).toBeNull();
	});
});

describe("mod-queue: filters and counters", () => {

	const filters: ModFilters = { facets: PRESETS.pending, sort: "newest", mimetype: "visual", category: "CSAM", pubkey: "", since: "", until: "" };

	it("one month box is that month, two are a range in either order", () => {
		expect(monthRange("", "")).toEqual({ since: "", until: "" });
		expect(monthRange("2026-02", "")).toEqual({ since: "2026-02-01", until: "2026-02-28" });
		expect(monthRange("2024-02", "")).toEqual({ since: "2024-02-01", until: "2024-02-29" });
		expect(monthRange("2026-03", "2026-07")).toEqual({ since: "2026-03-01", until: "2026-07-31" });
		expect(monthRange("2026-07", "2026-03")).toEqual({ since: "2026-03-01", until: "2026-07-31" });
	});

	it("builds the query of the endpoint; the category only counts for banned files", () => {
		expect(queryOf(filters, { limit: "60" })).toBe("active=1&checked=0&nsfw=&banned=0&limit=60&mimetype=visual");
		expect(queryOf({ ...filters, facets: PRESETS.banned, sort: "largest", mimetype: "", pubkey: "ab", since: "2026-01-01", until: "2026-01-31" }, { limit: "60", cursor: "900", cursorsize: "12" }))
			.toBe("active=&checked=&nsfw=&banned=1&limit=60&cursor=900&cursorsize=12&sort=largest&category=CSAM&pubkey=ab&since=2026-01-01&until=2026-01-31");
	});

	it("sends what is typed only when it is whole", () => {
		for (const text of ["subema", "subema@nostrcheck.me", "ab".repeat(32), `${"ab".repeat(32)}.webp`, `https://a.test/${"ab".repeat(32)}`, `npub1${"q".repeat(58)}`]) expect(isSearchable(text)).toBe(true);
		for (const text of ["", "npub1qq", "ab".repeat(20), "two words", "a@b@c"]) expect(isSearchable(text)).toBe(false);
	});

	it("plays videos from the admin preview", () => {
		expect(videoUrl(file({ filename: "a b.mp4" }))).toBe("/api/v2/admin/mediapreview/ab/a%20b.mp4");
	});

	it("writes the counter line", () => {
		expect(counterParts("pending", 1200, 900, 60, 0)).toEqual(["900 pending", "60 loaded", "1,200 pending on the server"]);
		expect(counterParts("pending", 50, 50, 48, 2)).toEqual(["50 pending", "48 loaded", "2 done here"]);
		expect(counterParts("", 50, 7, 7, 0)).toEqual(["7 in this filter", "7 loaded", "50 pending on the server"]);
		expect(counterParts("banned", null, 7, 7, 0)).toEqual(["7 banned", "7 loaded"]);
		expect(counterParts("all", null, 1, 1, 0)).toEqual(["1 file", "1 loaded"]);
		expect(counterParts("all", null, null, 0, 0)).toEqual(["0 loaded"]);
	});
});

describe("what a file is, in words", () => {
	const row = { banned: 0, active: 1, checked: 1, nsfw: 0, visibility: 1 };
	it("says who can see it", () => {
		expect(stateWords(row)).toMatch(/public/);
		expect(stateWords({ ...row, nsfw: 1 })).toMatch(/NSFW.*with its link/);
		expect(stateWords({ ...row, checked: 0 })).toMatch(/Waiting/);
		expect(stateWords({ ...row, active: 0 })).toMatch(/not found/);
		expect(stateWords({ ...row, active: 0, banned: 1 })).toMatch(/Banned/);
	});
});

describe("the files people reported", () => {
	it("leave the list when they are banned or their reports dismissed", () => {
		const filters = { ...firstFilters(null), facets: PRESETS.all, reported: true };
		const reported = file({ reports: { count: 1, types: ["illegal"], texts: [], since: 1 } } as never);
		expect(matchesFilters(reported, filters)).toBe(true);
		expect(matchesFilters({ ...reported, banned: 1 }, filters)).toBe(false);
		expect(matchesFilters({ ...reported, reports: null }, filters)).toBe(false);
		const nudity = { ...reported, nsfw: 1, reports: { count: 1, types: ["nudity"], texts: [], since: 1 } };
		expect(matchesFilters(nudity, filters)).toBe(false);
		expect(matchesFilters({ ...nudity, nsfw: 0 }, filters)).toBe(true);
		expect(matchesFilters({ ...reported, nsfw: 1 }, filters)).toBe(true);
		expect(queryOf(filters, {})).toContain("reported=1");
	});
});
