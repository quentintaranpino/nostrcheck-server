import { describe, test, expect, vi } from "vitest";
import { Request, Response } from "express";

import { blossomMethods, blossomRequestPath, getBlossomRoute, getUploadEndpoint, parseRangeHeader } from "../lib/blossom/BUD01.js";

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
		expect(getBlossomRoute(`/list/${hash}`)?.methods).toEqual(["GET", "HEAD", "OPTIONS"]);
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

describe("BUD-01 range requests", () => {

	test("no header or garbage serves the whole blob", () => {
		expect(parseRangeHeader(undefined, 1000)).toEqual({ status: "full" });
		expect(parseRangeHeader("", 1000)).toEqual({ status: "full" });
		expect(parseRangeHeader("bytes=-", 1000)).toEqual({ status: "full" });
		expect(parseRangeHeader("items=0-10", 1000)).toEqual({ status: "full" });
		expect(parseRangeHeader("bytes=abc-10", 1000)).toEqual({ status: "full" });
		expect(parseRangeHeader("bytes=0-1,5-6", 1000)).toEqual({ status: "full" });
	});

	test("start greater than end is ignored, never a negative length", () => {
		expect(parseRangeHeader("bytes=500-100", 1000)).toEqual({ status: "full" });
	});

	test("valid ranges, end clamped to the last byte", () => {
		expect(parseRangeHeader("bytes=0-99", 1000)).toEqual({ status: "partial", start: 0, end: 99 });
		expect(parseRangeHeader("bytes=900-", 1000)).toEqual({ status: "partial", start: 900, end: 999 });
		expect(parseRangeHeader("bytes=900-5000", 1000)).toEqual({ status: "partial", start: 900, end: 999 });
		expect(parseRangeHeader("bytes=-100", 1000)).toEqual({ status: "partial", start: 900, end: 999 });
		expect(parseRangeHeader("bytes=-5000", 1000)).toEqual({ status: "partial", start: 0, end: 999 });
	});

	test("416 only when the start is past the end of the blob", () => {
		expect(parseRangeHeader("bytes=1000-", 1000)).toEqual({ status: "unsatisfiable" });
		expect(parseRangeHeader("bytes=1000-2000", 1000)).toEqual({ status: "unsatisfiable" });
		expect(parseRangeHeader("bytes=-0", 1000)).toEqual({ status: "unsatisfiable" });
		expect(parseRangeHeader("bytes=999-999", 1000)).toEqual({ status: "partial", start: 999, end: 999 });
	});

});

describe("BUD-11 endpoint of an upload request", () => {

	// The `t` verb follows from this. Development mode skips the `t` check, so it is tested here.
	test("media only on the media endpoint itself", () => {
		expect(getUploadEndpoint("PUT", "/media")).toEqual("media");
		expect(getUploadEndpoint("HEAD", "/media")).toEqual("media");
		expect(getUploadEndpoint("PUT", "/api/v2/media")).toEqual("media");
		expect(getUploadEndpoint("PUT", "/api/v2/media/")).toEqual("media");
		// cdn.<domain>/media after the nginx rewrite
		expect(getUploadEndpoint("HEAD", "/api/v2/media/media")).toEqual("media");
		expect(getUploadEndpoint("PUT", "/api/v2/media/media")).toEqual("media");
	});

	test("upload everywhere else, mirror on /mirror", () => {
		expect(getUploadEndpoint("PUT", "/upload")).toEqual("upload");
		expect(getUploadEndpoint("HEAD", "/upload")).toEqual("upload");
		expect(getUploadEndpoint("PUT", "/api/v2/media/upload")).toEqual("upload");
		expect(getUploadEndpoint("HEAD", "/api/v2/media/upload")).toEqual("upload");
		expect(getUploadEndpoint("PUT", `/${hash}`)).toEqual("upload");
		expect(getUploadEndpoint("PUT", `/api/v2/media/${hash}`)).toEqual("upload");
		expect(getUploadEndpoint("POST", "/api/v2/media")).toEqual("upload");
		expect(getUploadEndpoint("PUT", "/mirror")).toEqual("mirror");
		expect(getUploadEndpoint("PUT", "/api/v2/media/mirror")).toEqual("mirror");
	});

	// PUT /media converts and /upload must not: every form Express routes has to agree.
	test("a trailing slash or upper case is the same endpoint", () => {
		expect(getUploadEndpoint("PUT", "/upload/")).toEqual("upload");
		expect(getUploadEndpoint("PUT", "/api/v2/media/upload/")).toEqual("upload");
		expect(getUploadEndpoint("PUT", "/mirror/")).toEqual("mirror");
		expect(getUploadEndpoint("PUT", "/MIRROR")).toEqual("mirror");
		expect(getUploadEndpoint("PUT", "/Media/")).toEqual("media");
	});

});

describe("Blossom path on the cdn host", () => {

	const req = (hostname: string, path: string) => ({ hostname, path } as unknown as Request);

	test("cdn.<domain> strips the /api/v2/media prefix nginx adds", () => {
		expect(blossomRequestPath(req("cdn.nostrcheck.me", "/api/v2/media/upload"))).toEqual("/upload");
		expect(blossomRequestPath(req("cdn.nostrcheck.me", `/api/v2/media/list/${hash}`))).toEqual(`/list/${hash}`);
		expect(blossomRequestPath(req("cdn.nostrcheck.me", "/api/v2/media/"))).toEqual("/");
		expect(blossomRequestPath(req("cdn.nostrcheck.me", "/api/v2/media"))).toEqual("/");
	});

	test("other hosts keep the path", () => {
		expect(blossomRequestPath(req("nostrcheck.me", "/api/v2/media/upload"))).toEqual("/api/v2/media/upload");
		expect(blossomRequestPath(req("nostrcheck.me", "/upload"))).toEqual("/upload");
	});

});
