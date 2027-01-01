import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";

vi.mock("../src/lib/redis/client.js", () => ({ initRedis: async () => ({}) }));
vi.mock("../src/lib/relay/bans.js", () => ({}));
const query = vi.fn(async () => [[]]);
vi.mock("../src/lib/database/core.js", () => ({ connect: async () => ({ query }), dbMultiSelect: vi.fn(async () => []) }));

import { REFUSALS, appOf, bytesTop, refusalCode, usageApps, usageBars, usageEvents, usageOpen, usageReasons } from "../src/lib/frontend/usage.js";
import type { UsageRow } from "../src/lib/frontend/usage.js";
import { defaultConfig } from "../src/interfaces/config.js";
import { sectionOf } from "../src/lib/frontend/settings/index.js";
import { flushUsage, noteConnection, noteEvent, noteMessage, noteReply, sampleOpen } from "../src/lib/relay/usage.js";

describe("who connects to the relay", () => {
	it("goes by the robot, the site and the app, in that order", () => {
		const browser = "Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0";
		expect(appOf("Mozilla/5.0 (compatible; ExaSearchBot/1.0)", "https://nostter.app")).toBe("ExaSearchBot");
		expect(appOf(browser, "https://www.nostter.app")).toBe("nostter.app");
		expect(appOf(undefined, undefined, "nostter.app")).toBe("nostter.app");
		expect(appOf("Amethyst/1.22.2", undefined)).toBe("Amethyst");
		expect(appOf(browser, undefined)).toBe("A browser");
		expect(appOf(browser, "chrome-extension://abcdef")).toBe("Browser extensions");
		expect(appOf(browser, "null")).toBe("A browser");
		expect(appOf("-", undefined)).toBe("Not said");
		expect(appOf(undefined, undefined)).toBe("Not said");
	});
	it("never keeps what would break the count", () => {
		for (const said of ["a|b", "<b>x</b>", "x".repeat(500), "né"]) expect(appOf(said, `https://${said}`)).toMatch(/^[\w .-]{2,80}$/);
	});
});

describe("why something is refused", () => {
	it("has one reason for each answer of the relay", () => {
		const said: Record<string, string> = {
			"rate-limited: too many messages": "messages",
			"rate-limited: too many direct messages today": "dms",
			"rate-limited: too many old events, try again later": "old",
			"rate-limited: relay is busy, try again later": "busy",
			"error: the relay is busy, try again in a moment": "busy",
			"rate-limited: too many requests being answered on this connection": "answers",
			"blocked: at most 200 open subscriptions per connection": "subscriptions",
			"blocked: subscription limit reached": "subscriptions",
			"unsupported: too many filters, max 20": "filters",
			"unsupported: subscription id too long": "subid",
			"error: message too large": "message",
			"blocked: event content too large": "content",
			"blocked: too many tags": "tags",
			"blocked: invalid tags: foo, bar": "tagnames",
			"pow: difficulty 3 is less than 20": "work",
			"restricted: the author of this event is not a member of this relay": "members",
			"auth-required: this relay requires authentication": "signin",
			"auth-required: this event may only be published by its author": "protected",
			"blocked: banned pubkey": "banned",
			"invalid: event has expired": "expired",
			"invalid: Event timestamp is not valid": "date",
			"invalid: Event signature is not valid": "signature",
			"error: could not store the event, try again later": "error",
			"invalid: malformed message": "malformed",
			"unsupported: invalid filters": "malformed",
			"duplicate: a newer version of this event is already stored": "older",
			"blocked: this event was deleted by its author": "deleted",
			"blocked: no links for new people": "other",
		};
		for (const [text, code] of Object.entries(said)) expect([text, refusalCode(text)]).toEqual([text, code]);
	});
	it("takes to settings that exist", () => {
		for (const { setting } of REFUSALS) if (setting) {
			const keys = sectionOf(setting[0], defaultConfig).groups.flatMap(group => group.fields.map(field => field.key));
			expect(keys).toContain(setting[1]);
		}
	});
});

const row = (kind: UsageRow["kind"], name: string, amount: number, day: string = "2026-12-31"): UsageRow => ({ day, kind, name, amount });
const rows = [
	row("connections", "nostter.app", 30), row("connections", "nostter.app", 12, "2026-12-30"), row("connections", "A browser", 4),
	row("messages", "nostter.app", 100), row("bytes", "A browser", 5000),
	row("refused", "filters A browser", 8), row("refused", "filters nostter.app", 2), row("hit", "filters A browser", 3), row("hit", "filters nostter.app", 1),
	row("refused", "older nostter.app", 50), row("hit", "older nostter.app", 5),
];

describe("what the page says", () => {
	it("adds up by app, without what is normal among the refused", () => {
		expect(usageApps(rows)).toEqual([
			{ name: "nostter.app", open: 0, connections: 42, messages: 100, bytes: 0, refused: 2 },
			{ name: "A browser", open: 0, connections: 4, messages: 0, bytes: 5000, refused: 8 },
		]);
	});
	it("says who gets each reason the most", () => {
		const [older, filters] = usageReasons(rows);
		expect(older).toMatchObject({ code: "older", normal: true, messages: 50 });
		expect(filters).toMatchObject({ code: "filters", messages: 10, connections: 4, app: "A browser", share: 0.8 });
	});
	it("adds up the data by kind of event, and leaves the apps alone", () => {
		const sent = [row("live", "29333", 900), row("sent", "29333", 30), row("asked", "1", 400), row("live", "1", 100), row("sent", "1", 5), row("live", "Others", 1)];
		expect(usageEvents([...rows, ...sent])).toEqual([
			{ name: "Kind 29333", passing: true, sent: 30, live: 900, asked: 0, total: 900 },
			{ name: "Note (kind 1)", passing: false, sent: 5, live: 100, asked: 400, total: 500 },
			{ name: "Others", passing: false, sent: 0, live: 1, asked: 0, total: 1 },
		]);
		expect(usageApps([...rows, ...sent])).toEqual(usageApps(rows));
	});
	it("draws the refused without what is normal", () => {
		const bars = usageBars(rows, "refused", "30d", new Date(2026, 11, 31, 12));
		expect(bars[bars.length - 1].files).toBe(10);
	});
	it("gives the average of connections open at once, and the most", () => {
		const open = [
			row("samples", "", 10, "2026-12-30"), row("open", "nostter.app", 1000, "2026-12-30"), row("peak", "", 180, "2026-12-30"),
			row("samples", "", 30), row("open", "nostter.app", 6000), row("open", "A browser", 15), row("peak", "", 260),
		];
		const days = usageOpen(open, "30d", new Date(2026, 11, 31, 12));
		expect(days).toMatchObject({ average: 175, peak: 260, since: "2026-12-30" });
		expect(days.bars.slice(-3).map(bar => [bar.files, bar.bytes])).toEqual([[0, 0], [100, 180], [201, 260]]);
		const months = usageOpen(open, "12m", new Date(2026, 11, 31, 12)).bars;
		expect(months[months.length - 1]).toMatchObject({ files: 175, bytes: 260 });
		expect(usageApps(open).map(app => [app.name, app.open])).toEqual([["nostter.app", 175], ["A browser", 0.375]]);
		expect(usageOpen([], "30d", new Date())).toMatchObject({ average: 0, peak: 0, since: "" });
	});
	it("ends the scale of sizes in a round number", () => {
		expect(bytesTop(0)).toBe(4);
		expect(bytesTop(3.2 * 1024 ** 3)).toBe(4 * 1024 ** 3);
		expect(bytesTop(700 * 1024 ** 2)).toBe(800 * 1024 ** 2);
	});
});

describe("counting a connection", () => {
	it("writes numbers, and one hit for each reason", async () => {
		const raw = { bytesWritten: 150 };
		const socket = Object.assign(new EventEmitter(), { _socket: raw }) as unknown as Parameters<typeof noteReply>[0];
		noteReply(socket, ["CLOSED", "a", "unsupported: too many filters, max 20"]);
		noteConnection(socket, { headers: { "user-agent": "Amethyst/1.22.2" } } as Parameters<typeof noteConnection>[1]);
		noteMessage(socket);
		sampleOpen();
		sampleOpen();
		noteReply(socket, ["CLOSED", "a", "unsupported: too many filters, max 20"]);
		noteReply(socket, ["CLOSED", "b", "unsupported: too many filters, max 20"]);
		noteReply(socket, ["NOTICE", "blocked: too many tags"]);
		noteReply(socket, ["OK", "id", false, "blocked: too many tags"]);
		noteReply(socket, ["OK", "id", true, ""]);
		noteReply(socket, ["NOTICE", "error: message too large"], true);
		noteReply(socket, ["EVENT", "a", {}]);
		noteReply(socket, "[\"CLOSED\"]");
		noteEvent(1, 300, "asked");
		noteEvent(1, 200, "live");
		raw.bytesWritten = 1150;
		(socket as unknown as EventEmitter).emit("close");
		await flushUsage();
		const values = (query.mock.calls[0] as unknown[])[1] as (string | number)[];
		const counted = Object.fromEntries(Array.from({ length: values.length / 4 }, (_, i) => [`${values[i * 4 + 1]} ${values[i * 4 + 2]}`, values[i * 4 + 3]]));
		expect(counted).toEqual({
			"connections Amethyst": 1, "messages Amethyst": 1, "samples ": 2, "open Amethyst": 2, "peak ": 1, "bytes Amethyst": 1000,
			"refused filters Amethyst": 2, "hit filters Amethyst": 1, "refused tags Amethyst": 1, "hit tags Amethyst": 1,
			"refused message Amethyst": 1, "hit message Amethyst": 1,
			"live 1": 200, "asked 1": 300, "sent 1": 2,
		});
		await flushUsage();
		expect(query).toHaveBeenCalledTimes(1);
	});
});
