import { describe, expect, it, vi } from "vitest";

// They look for Redis and the database as soon as they load, and there are none on GitHub.
vi.mock("../src/lib/redis/client.js", () => ({ initRedis: async () => ({}) }));
vi.mock("../src/lib/relay/bans.js", () => ({}));
vi.mock("../src/lib/database/core.js", async original => ({ ...await original<object>(), connect: vi.fn() }));

import { groupDomains } from "../src/client/lib/domain-options.js";
import { isVisit, noteSale, pageOf, salesOf, siteOf, takeSeen, topVisits, visitorsUntil, waitForSeen } from "../src/lib/visits.js";

const browser = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "user-agent": "Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0" };

describe("what counts as a visit", () => {
	it("counts somebody opening a page", () => {
		expect(isVisit("GET", browser)).toBe(true);
	});
	it("leaves out robots, scripts and pages loaded ahead", () => {
		expect(isVisit("GET", { "user-agent": browser["user-agent"] })).toBe(false);
		expect(isVisit("GET", { ...browser, "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" })).toBe(false);
		expect(isVisit("GET", { ...browser, "user-agent": undefined })).toBe(false);
		expect(isVisit("GET", { ...browser, "sec-fetch-dest": "iframe" })).toBe(false);
		expect(isVisit("GET", { ...browser, "sec-purpose": "prefetch;prerender" })).toBe(false);
		expect(isVisit("POST", browser)).toBe(false);
	});
	it("names the page and never whose it is", () => {
		expect(pageOf("/")).toBe("Home");
		expect(pageOf("/api/v2/")).toBe("Home");
		expect(pageOf("/gallery?q=cats")).toBe("Gallery");
		expect(pageOf("/u/somebody")).toBe("Profiles");
		expect(pageOf("/api/v2/profile/npub1abc")).toBe("Profiles");
		for (const url of ["/dashboard", "/settings/relay", "/media/abc.webp", "/constructor", "/api/v2/media/x"]) expect(pageOf(url)).toBe("");
	});
	it("keeps the name of the other site and nothing else of its address", () => {
		expect(siteOf("https://www.example.com/a/b?user=1", "cross-site", "nc.test")).toBe("example.com");
		expect(siteOf("https://nc.test/gallery", undefined, "nc.test")).toBe("");
		expect(siteOf("https://cdn.nc.test/", "same-site", "nc.test")).toBe("");
		expect(siteOf("https://relay.other.test/", "cross-site", "nc.test")).toBe("");
		expect(siteOf("android-app://org.app", "cross-site", "nc.test")).toBe("");
		expect(siteOf("nonsense", undefined, "nc.test")).toBe("");
		expect(siteOf(undefined, "none", "nc.test")).toBe("");
	});
	it("adds up by name, the biggest first", () => {
		const rows = [["page", "Home", 2], ["page", "Gallery", 5], ["page", "Home", 4], ["visitors", "", 9]].map(([kind, name, visits]) => ({ day: "2026-12-27", kind, name, visits })) as Parameters<typeof topVisits>[0];
		expect(topVisits(rows, "page", 5)).toEqual([{ name: "Home", visits: 6 }, { name: "Gallery", visits: 5 }]);
		expect(topVisits(rows, "page", 1).length).toBe(1);
	});
});

describe("names with a price", () => {
	it("counts who sees one once a day for each domain", async () => {
		const { connect } = await import("../src/lib/database/core.js");
		const now = new Date("2026-12-31T10:00:00");
		for (const [domain, who] of [["a.test", "x"], ["a.test", "x"], ["b.test", "x"], ["a.test", "y"]]) noteSale("price", domain, who, now);
		noteSale("invoice", "a.test", "", now);
		noteSale("invoice", "a.test", "", now);
		noteSale("paid", "a.test", "", now);
		const { flushVisits } = await import("../src/lib/visits.js");
		const query = vi.fn(async (_sql: string, _params: string[]) => []);
		vi.mocked(connect).mockResolvedValueOnce({ query } as any);
		await flushVisits();
		const params = query.mock.calls[0][1] as unknown as (string | number)[];
		const rows = Array.from({ length: params.length / 4 }, (_, i) => ({ day: params[i * 4], kind: params[i * 4 + 1], name: params[i * 4 + 2], visits: params[i * 4 + 3] })) as Parameters<typeof salesOf>[0];
		expect(salesOf(rows)).toEqual([{ domain: "a.test", price: 2, invoice: 2, paid: 1 }, { domain: "b.test", price: 1, invoice: 0, paid: 0 }]);
	});
	it("tells the domains apart by what they cost", () => {
		const domains = { "free.test": {}, "paid.test": { requirepayment: true }, "club.test": { requireinvite: true }, "both.test": { requirepayment: true, requireinvite: true } };
		expect(groupDomains(domains)).toEqual([{ label: "Free", names: ["free.test"] }, { label: "Free with an invitation", names: ["club.test"] }, { label: "Paid once", names: ["paid.test", "both.test"] }]);
		expect(groupDomains({ "free.test": {} }).length).toBe(1);
	});
});

describe("a page counts when its style sheet is asked for", () => {
	it("once per page, and only for who got it", () => {
		waitForSeen("Home", "example.com", "a", 1000);
		waitForSeen("Relay", "", "a", 2000);
		expect(takeSeen("b", 3000)).toBeNull();
		expect(takeSeen("a", 3000)).toMatchObject({ page: "Home", site: "example.com" });
		expect(takeSeen("a", 3000)).toMatchObject({ page: "Relay" });
		expect(takeSeen("a", 3000)).toBeNull();
	});
	it("forgets the ones that never do", () => {
		waitForSeen("Profiles", "", "robot", 1000);
		expect(takeSeen("robot", 62000)).toBeNull();
	});
});

describe("visitors of a day by a moment of it", () => {
	const row = (day: string, kind: string, name: string, visits: number) => ({ day, kind, name, visits }) as Parameters<typeof visitorsUntil>[0][number];
	const rows = [row("2026-12-26", "visitors", "", 40), row("2026-12-27", "visitors", "", 30), row("2026-12-27", "hour", "09", 10), row("2026-12-27", "hour", "10", 8), row("2026-12-27", "hour", "20", 12)];
	it("adds the days before and the hours so far", () => {
		expect(visitorsUntil(rows, new Date(2026, 11, 27), new Date(2026, 11, 27, 10, 30))).toBe(14);
		expect(visitorsUntil(rows, new Date(2026, 11, 26), new Date(2026, 11, 27, 10, 30))).toBe(54);
	});
	it("doesn't guess a day without all its hours", () => {
		expect(visitorsUntil(rows.slice(0, 3), new Date(2026, 11, 27), new Date(2026, 11, 27, 10, 30))).toBeNull();
	});
});
