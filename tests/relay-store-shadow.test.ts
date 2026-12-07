import { describe, it, expect } from "vitest";
import { compareAnswers, getFilterClass, getReqClass, percentile } from "../src/lib/relay/store/compare.js";
import { makeEvent } from "./relay-store-helpers.js";

const pk = "3c9849383bdea883b0bd16fece1ed36d37e37cdde3ce43b17ea4e9192ec11289";
const id = "5b4fc7fed15672fefe65d2426f67197b71ccc82aa0cc8a9e94f683eb78e07651";
const NOW = 1800000000;

describe("shadow classes", () => {
	it("names a filter after what drives it", () => {
		expect(getFilterClass({ ids: [id] })).toBe("ids");
		expect(getFilterClass({ ids: [id], kinds: [1] })).toBe("ids");
		expect(getFilterClass({ authors: [pk], kinds: [1], limit: 20 })).toBe("authors+kinds");
		expect(getFilterClass({ authors: [pk], since: 5 })).toBe("authors");
		expect(getFilterClass({ kinds: [1] })).toBe("kinds");
		expect(getFilterClass({ since: 5 })).toBe("time");
		expect(getFilterClass({ authors: [pk], "#p": [pk] })).toBe("tags");
	});
	it("names a REQ after its filters, and keeps searches apart", () => {
		expect(getFilterClass({ authors: [pk], search: "x" })).toBe("search");
		expect(getReqClass([{ ids: [id] }, { authors: [pk] }])).toBe("mixed");
		expect(getReqClass([{ ids: [id] }, { ids: [id], limit: 1 }])).toBe("ids");
		expect(getReqClass([{ ids: [id] }, { kinds: [1], search: "x" }])).toBe("search");
	});
});

describe("shadow comparison", () => {
	const a = makeEvent({ created_at: 300 });
	const b = makeEvent({ created_at: 200 });
	const c = makeEvent({ created_at: 100 });
	const side = (events: ReturnType<typeof makeEvent>[], more = false, complete = !more) => ({ events, more, complete });

	it("is equal whatever the order", () => {
		expect(compareAnswers(side([a, b]), side([b, a]), NOW)).toMatchObject({ equal: true, explained: true });
		expect(compareAnswers(side([]), side([]), NOW).equal).toBe(true);
	});

	it("does not explain an event only one side has", () => {
		expect(compareAnswers(side([a, b]), side([a]), NOW)).toMatchObject({ equal: false, explained: false, missing: [b.id], extra: [] });
		expect(compareAnswers(side([a]), side([a, b]), NOW)).toMatchObject({ equal: false, explained: false, missing: [], extra: [b.id] });
	});

	it("explains old versions of replaceable events and expired ones", () => {
		const profile = makeEvent({ kind: 0, created_at: 50 });
		const expired = makeEvent({ created_at: 50, tags: [["expiration", String(NOW - 1)]] });
		expect(compareAnswers(side([a, profile]), side([a]), NOW)).toMatchObject({ explained: true, reasons: ["superseded"] });
		expect(compareAnswers(side([a, expired]), side([a]), NOW)).toMatchObject({ explained: true, reasons: ["expired"] });
	});

	it("explains a different cut inside a tie, and only there", () => {
		const t1 = makeEvent({ created_at: 200 });
		const t2 = makeEvent({ created_at: 200 });
		expect(compareAnswers(side([a, t1], true), side([a, t2], true), NOW)).toMatchObject({ explained: true, reasons: ["tie"] });
		expect(compareAnswers(side([a, b], true), side([a, c], true), NOW).explained).toBe(false);
	});

	it("explains what a side that did not finish is missing", () => {
		expect(compareAnswers(side([a], false, false), side([a, b]), NOW)).toMatchObject({ explained: true, reasons: ["served-incomplete"] });
		expect(compareAnswers(side([a, b]), side([a], false, false), NOW)).toMatchObject({ explained: true, reasons: ["store-incomplete"] });
	});

	it("takes percentiles of the latencies", () => {
		expect(percentile([], 0.5)).toBe(0);
		expect(percentile([5, 1, 3], 0.5)).toBe(3);
		expect(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 0.99)).toBe(100);
	});
});
