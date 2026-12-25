import { describe, expect, it } from "vitest";
import { accountFormat, accountNav, chartTop, fillKinds, readRange, storageCover, storageMeter, uploadsByRange } from "../src/lib/frontend/account.js";

const now = new Date(2026, 11, 24, 15, 30);

describe("account statistics", () => {
	it("puts each day in its bar and keeps the empty ones", () => {
		const bars = uploadsByRange([{ day: "2026-12-24", files: 2, bytes: 10 }, { day: "2026-11-25", files: 1, bytes: 5 }, { day: "2026-11-24", files: 9, bytes: 9 }], "30d", now);
		expect(bars.length).toBe(30);
		expect(bars[29]).toMatchObject({ files: 2, bytes: 10, label: "Dec 24" });
		expect(bars[0]).toMatchObject({ files: 1, label: "Nov 25" });
		// The day before the first bar is left out.
		expect(bars.reduce((sum, bar) => sum + bar.files, 0)).toBe(3);
	});
	it("groups by weeks that end today and by calendar months", () => {
		const rows = [{ day: "2026-12-18", files: 1, bytes: 1 }, { day: "2026-12-17", files: 4, bytes: 1 }, { day: "2026-01-01", files: 7, bytes: 1 }];
		const weeks = uploadsByRange(rows, "12w", now);
		expect(weeks.slice(-2).map(bar => bar.files)).toEqual([4, 1]);
		const months = uploadsByRange(rows, "12m", now);
		expect(months.map(bar => bar.files)).toEqual([7, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5]);
		expect(months[0].label).toBe("Jan 2026");
	});
	it("scales to an even number that holds the tallest bar", () => {
		for (const max of [0, 1, 4, 5, 9, 10, 11, 37, 99, 100, 101, 640, 12345]) {
			expect(chartTop(max)).toBeGreaterThanOrEqual(Math.max(4, max));
			expect(chartTop(max) % 2).toBe(0);
		}
		expect(chartTop(170)).toBe(200);
	});
	it("always lists the four kinds, and reads only known periods", () => {
		expect(fillKinds([{ kind: "video", files: 3, bytes: 9 }]).map(kind => kind.files)).toEqual([0, 3, 0, 0]);
		expect(readRange("12m")).toBe("12m");
		expect(readRange("1 OR 1")).toBe("30d");
		expect(readRange(undefined)).toBe("30d");
	});
	it("marks the current page and hides files without the media module", () => {
		expect(accountNav("stats", ["media"]).filter(item => item.current).map(item => item.key)).toEqual(["stats"]);
		expect(accountNav("overview", []).some(item => item.key == "files")).toBe(false);
	});
	it("draws the storage meter: free, paid extra and what is over", () => {
		const GB = 1024 ** 3;
		const quota = { free: 5 * GB, extra: 0, paidUntil: null, pricePerGbMonth: 500, due: 0 };
		expect(storageMeter({ bytes: GB, files: 1, quota: null })).toBeNull();
		expect(storageMeter({ bytes: GB, files: 1, quota })).toMatchObject({ tone: "ok", now: 20, base: 20, extra: 0, excess: 0, tick: null });
		expect(storageMeter({ bytes: 4.5 * GB, files: 1, quota })?.tone).toBe("near");
		expect(storageMeter({ bytes: 10 * GB, files: 1, quota })).toMatchObject({ tone: "over", over: true, now: 100, base: 50, excess: 50, tick: 50 });
		expect(storageMeter({ bytes: 9 * GB, files: 1, quota: { ...quota, extra: 5 * GB } })).toMatchObject({ tone: "ok", base: 50, extra: 40, excess: 0 });
	});
	it("says until when the storage in use is covered", () => {
		const GB = 1024 ** 3;
		const quota = { free: 5 * GB, extra: 0, paidUntil: null as string | null, pricePerGbMonth: 500, due: 0 };
		const paid = { ...quota, extra: 2 * GB, paidUntil: "2027-01-10T00:00:00Z" };
		const until = (balance: number) => storageCover({ bytes: 6.5 * GB, files: 1, quota: paid }, balance)?.until?.toISOString().slice(0, 10);
		expect(storageCover({ bytes: GB, files: 1, quota: null }, 0)).toBeNull();
		expect(storageCover({ bytes: GB, files: 1, quota }, 0)).toMatchObject({ free: true, until: null });
		// 2 GB over the free ones: 1,000 sats a month.
		expect(until(999)).toBe("2027-01-10");
		expect(until(2500)).toBe("2027-03-11");
		expect(storageCover({ bytes: 9 * GB, files: 1, quota: paid }, 50000)).toBeNull();
	});
	it("writes sizes the way the pages show them", () => {
		expect(accountFormat.size(5 * 1024 ** 3)).toBe("5 GB");
		expect(accountFormat.bytes(1536)).toBe("2 KB");
		expect(accountFormat.sats(21000)).toBe("21,000 sats");
	});
});
