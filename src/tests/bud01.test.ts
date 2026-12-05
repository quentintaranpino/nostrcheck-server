import { describe, test, expect, vi } from "vitest";
import { Request, Response } from "express";

import { blossomMethods, getBlossomRoute } from "../lib/blossom/BUD01.js";

// Unit tests: no running server needed. The middleware runs against stub req/res.
const hash = "b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553";

const run = (method: string, path: string) => {
	const headers: Record<string, string> = {};
	const res = {
		statusCode: 200,
		body: undefined as unknown,
		ended: false,
		setHeader: (k: string, v: string) => { headers[k.toLowerCase()] = v; },
		status(code: number) { this.statusCode = code; return this; },
		end() { this.ended = true; return this; },
		send(body: unknown) { this.body = body; this.ended = true; return this; },
	};
	const next = vi.fn();
	blossomMethods({ method, path } as Request, res as unknown as Response, next);
	return { res, headers, next };
};

describe("BUD-01 feature discovery", () => {

	test("route table", () => {
		expect(getBlossomRoute(`/${hash}`)?.methods).toEqual(["GET", "HEAD", "PUT", "POST", "DELETE", "OPTIONS"]);
		expect(getBlossomRoute(`/${hash}.pdf`)?.methods).toContain("GET");
		expect(getBlossomRoute("/upload")?.methods).toEqual(["PUT", "HEAD", "OPTIONS"]);
		expect(getBlossomRoute("/media")?.methods).toEqual(["PUT", "HEAD", "OPTIONS"]);
		expect(getBlossomRoute("/mirror")?.methods).toEqual(["PUT", "OPTIONS"]);
		expect(getBlossomRoute(`/list/${hash}`)?.methods).toEqual(["GET", "OPTIONS"]);
		expect(getBlossomRoute("/report")?.methods).toEqual(["PUT", "OPTIONS"]);
		expect(getBlossomRoute("/api/v2/media")).toBeNull();
		expect(getBlossomRoute("/list/abc")).toBeNull();
		expect(getBlossomRoute("/")).toBeNull();
	});

	test("OPTIONS answers 204 with Allow and the same CORS methods", () => {
		const { res, headers, next } = run("OPTIONS", `/${hash}`);
		expect(next).not.toHaveBeenCalled();
		expect(res.statusCode).toEqual(204);
		expect(res.body).toBeUndefined();
		expect(headers["allow"]).toEqual("GET, HEAD, PUT, POST, DELETE, OPTIONS");
		expect(headers["access-control-allow-methods"]).toEqual(headers["allow"]);
		expect(headers["access-control-allow-origin"]).toEqual("*");
		expect(headers["access-control-allow-headers"]).toMatch(/^Authorization,.*\*$/);
		expect(headers["access-control-expose-headers"].split(",")).toContain("Allow");
	});

	test("OPTIONS /media only advertises PUT, HEAD and OPTIONS", () => {
		const { headers } = run("OPTIONS", "/media");
		expect(headers["allow"]).toEqual("PUT, HEAD, OPTIONS");
	});

	test("unsupported methods get 405 with Allow and X-Reason", () => {
		const { res, headers, next } = run("DELETE", "/upload");
		expect(next).not.toHaveBeenCalled();
		expect(res.statusCode).toEqual(405);
		expect(headers["allow"]).toEqual("PUT, HEAD, OPTIONS");
		expect(headers["x-reason"]).toBeTruthy();
		expect(run("POST", "/media").res.statusCode).toEqual(405);
		expect(run("GET", "/report").res.statusCode).toEqual(405);
	});

	test("supported methods and other paths pass through", () => {
		expect(run("PUT", "/upload").next).toHaveBeenCalled();
		expect(run("GET", `/${hash}.png`).next).toHaveBeenCalled();
		// The CDN page lives on GET /media.
		expect(run("GET", "/media").next).toHaveBeenCalled();
		expect(run("OPTIONS", "/api/v2/register").next).toHaveBeenCalled();
		expect(run("PATCH", "/api/v2/media/1/visibility/0").next).toHaveBeenCalled();
	});

});
