import { describe, expect, it, vi } from "vitest";
import type { Response } from "express";

// They look for Redis and the database as soon as they load, and there are none on GitHub.
vi.mock("../src/lib/redis/client.js", () => ({ initRedis: async () => ({}) }));
vi.mock("../src/lib/relay/bans.js", () => ({}));

import { setAuthCookie } from "../src/lib/frontend.js";

const fakeResponse = () => ({ getHeader: () => undefined, cookie: vi.fn() });

describe("sign-in cookie", () => {
	it("is renewed with the token it is given", () => {
		const res = fakeResponse();
		setAuthCookie(res as unknown as Response, "token");
		expect(res.cookie).toHaveBeenCalledWith("authkey", "token", expect.any(Object));
	});

	it("is left alone when there is no token", () => {
		const res = fakeResponse();
		setAuthCookie(res as unknown as Response, "");
		setAuthCookie(res as unknown as Response, undefined as unknown as string);
		expect(res.cookie).not.toHaveBeenCalled();
	});
});
