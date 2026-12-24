import { describe, it, expect } from "vitest";

const BASE = "http://localhost:3000";
// A banned file whose object was deleted, on the server under test.
const BANNED_HASH = process.env.BANNED_HASH || "";
const MISSING_HASH = "0000000000000000000000000000000000000000000000000000000000000000";

describe("headMedia and bans", () => {

	it.skipIf(BANNED_HASH == "")("answers 451, as GET does here, for a banned hash even with no object on storage", async () => {
		const response = await fetch(`${BASE}/api/v2/media/${BANNED_HASH}`, { method: "HEAD" });
		expect(response.status).toBe(451);
		expect(response.headers.get("x-reason")).toBe("File is banned");
	}, 20000);

	it("still answers 404 for a hash that is not in the database", async () => {
		const response = await fetch(`${BASE}/api/v2/media/${MISSING_HASH}`, { method: "HEAD" });
		expect(response.status).toBe(404);
	}, 20000);

});
