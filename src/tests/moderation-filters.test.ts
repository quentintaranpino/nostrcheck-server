import { describe, test, expect, vi } from "vitest";

// Unit tests: no running server, Redis or database needed.
vi.mock("../lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../lib/redis/client.js", () => ({ initRedis: vi.fn(async () => ({ get: vi.fn(async () => null), set: vi.fn(async () => true) })) }));
vi.mock("../lib/database/core.js", () => ({ dbMultiSelect: vi.fn(async () => []), dbSelect: vi.fn(async () => []), dbSimpleSelect: vi.fn(async () => []) }));

import { findModerationTarget, mediaModerationWhere, parseMediaModerationFacets, mediaModerationFacetTag } from "../lib/admin.js";
import { mediaModerationFilters } from "../interfaces/admin.js";
import { dbMultiSelect } from "../lib/database/core.js";
import { hextoNpub } from "../lib/nostr/NIP19.js";

const banned = "EXISTS (SELECT 1 FROM banned WHERE banned.originid = CAST(mediafiles.id AS CHAR) AND banned.origintable = 'mediafiles' AND banned.active = '1')";
const base = { mimetype: "", pubkey: "", since: "", until: "" };

const where = (query: Record<string, unknown>, extra: Partial<mediaModerationFilters> = {}) => {
	const facets = parseMediaModerationFacets(query);
	if (facets === null) throw new Error("invalid facets");
	return mediaModerationWhere({ ...facets, ...base, ...extra });
};

describe("Moderation gallery filters", () => {

	test("legacy buckets keep their exact SQL", () => {
		expect(where({}).clause).toBe(`mediafiles.active = 1 AND mediafiles.checked <> 1 AND NOT ${banned}`);
		expect(where({ status: "pending" }).clause).toBe(`mediafiles.active = 1 AND mediafiles.checked <> 1 AND NOT ${banned}`);
		expect(where({ status: "checked" }).clause).toBe("mediafiles.checked = 1");
		expect(where({ status: "safe" }).clause).toBe("mediafiles.checked = 1 AND mediafiles.nsfw <> 1");
		expect(where({ status: "nsfw" }).clause).toBe("mediafiles.nsfw = 1");
		expect(where({ status: "active" }).clause).toBe("mediafiles.active = 1");
		expect(where({ status: "inactive" }).clause).toBe("mediafiles.active <> 1");
		expect(where({ status: "banned" }).clause).toBe(banned);
		expect(where({ status: "all" }).clause).toBe("1=1");
		// Unknown buckets are the pending queue, as before.
		expect(where({ status: "constructor" }).clause).toBe(where({}).clause);
	});

	test("facets combine with AND and win over status", () => {
		const { clause, params } = where({ status: "banned", active: "0", nsfw: "0", banned: "0" });
		expect(clause).toBe(`mediafiles.active <> 1 AND mediafiles.nsfw <> 1 AND NOT ${banned}`);
		expect(params).toEqual([]);
		expect(where({ active: "", checked: "any", nsfw: "", banned: "" }).clause).toBe("1=1");
	});

	test("malformed facet values are rejected, never passed through", () => {
		expect(parseMediaModerationFacets({ active: "2" })).toBeNull();
		expect(parseMediaModerationFacets({ checked: "1 OR 1=1" })).toBeNull();
		expect(parseMediaModerationFacets({ nsfw: ["1", "0"] })).toBeNull();
	});

	test("ban category only narrows banned files", () => {
		const onBanned = where({ banned: "1" }, { category: "CSAM" });
		expect(onBanned.clause).toContain("banned.category = ?");
		expect(onBanned.params).toEqual(["CSAM"]);
		const notBanned = where({ banned: "0" }, { category: "CSAM" });
		expect(notBanned.clause).not.toContain("banned.category");
		expect(notBanned.params).toEqual([]);
	});

	test("tag tells facet sets apart", () => {
		expect(mediaModerationFacetTag({ active: "1", checked: "0", nsfw: "", banned: "0" })).toBe("a1c0n*b0");
		expect(mediaModerationFacetTag({ active: "", checked: "", nsfw: "", banned: "" })).toBe("a*c*n*b*");
	});
});

describe("What is typed in the search", () => {

	const key = "ab".repeat(32), hash = "cd".repeat(32);
	const found = vi.mocked(dbMultiSelect);

	test("a key, in hex or npub", async () => {
		expect(await findModerationTarget("")).toEqual({ pubkey: "" });
		expect(await findModerationTarget(` ${key} `)).toEqual({ pubkey: key });
		expect(await findModerationTarget(await hextoNpub(key))).toEqual({ pubkey: key });
		expect(await findModerationTarget("npub1nope")).toBeNull();
	});

	test("a file, by its hash, its name or its link", async () => {
		found.mockResolvedValueOnce([{ id: 1 }]);
		expect(await findModerationTarget(hash.toUpperCase())).toEqual({ pubkey: "", hash });
		expect(await findModerationTarget(`${hash}.webp`)).toEqual({ pubkey: "", hash });
		expect(await findModerationTarget(`https://cdn.example.com/${key}/${hash}.webp`)).toEqual({ pubkey: "", hash });
		const { clause, params } = where({ status: "all" }, { hash });
		expect(clause).toBe("(mediafiles.hash = ? OR mediafiles.original_hash = ?)");
		expect(params).toEqual([hash, hash]);
	});

	test("a name, that can be of several keys or of none", async () => {
		found.mockResolvedValueOnce([{ hex: key }, { hex: hash }]);
		expect(await findModerationTarget("ana@a.test")).toEqual({ pubkey: "", uploaders: [key, hash] });
		expect(found.mock.calls.at(-1)![3]).toEqual(["ana", "a.test"]);
		expect(where({ status: "all" }, { uploaders: [key, hash] })).toEqual({ clause: "mediafiles.pubkey IN (?, ?)", params: [key, hash] });
		expect(await findModerationTarget("nobody")).toEqual({ pubkey: "", uploaders: [] });
		expect(where({ status: "all" }, { uploaders: [] }).clause).toBe("1 = 0");
		for (const text of ["a b", "a@b@c", "@a.test", "x/y"]) expect(await findModerationTarget(text)).toBeNull();
	});
});
