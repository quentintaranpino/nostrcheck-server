import { afterEach, describe, expect, test, vi } from 'vitest';
import { cloudflareRequest, toCloudflareIp } from "../lib/security/cloudflare.js";

// No live Cloudflare here: addresses are checked as pure input and the
// requests against a stubbed fetch.
describe("Cloudflare IP list sync", () => {

	afterEach(() => { vi.unstubAllGlobals(); });

	test("public addresses are pushed in Cloudflare's normalised form", () => {
		expect(toCloudflareIp("51.210.40.143")).toEqual("51.210.40.143");
		expect(toCloudflareIp("::ffff:51.210.40.143")).toEqual("51.210.40.143");
		expect(toCloudflareIp("2400:D400:0011:0019:0000:0000:0000:0002")).toEqual("2400:d400:11:19::2");
	});

	test("private, reserved and invalid addresses are skipped", () => {
		for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.1.1", "172.16.0.1", "100.64.0.1", "::1", "fe80::1", "fd00::1", "::ffff:10.0.0.1", "", "not-an-ip", "1.2.3"]) {
			expect(toCloudflareIp(ip)).toEqual("");
		}
	});

	test("requests carry the bearer token and a bare JSON array body", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true, result: { operation_id: "op1" }, errors: [] }), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);

		const result = await cloudflareRequest("token", "POST", "/accounts/acc/rules/lists/list/items", [{ ip: "51.210.40.143", comment: "c" }]);
		expect(result.success).toEqual(true);
		expect(result.result.operation_id).toEqual("op1");

		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toEqual("https://api.cloudflare.com/client/v4/accounts/acc/rules/lists/list/items");
		expect(init.method).toEqual("POST");
		expect(init.headers.Authorization).toEqual("Bearer token");
		expect(JSON.parse(init.body)).toEqual([{ ip: "51.210.40.143", comment: "c" }]);
	});

	test("API errors come back as a structured result, not an exception", async () => {
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }), { status: 403 })));
		const result = await cloudflareRequest("bad", "GET", "/accounts/acc/rules/lists");
		expect(result.success).toEqual(false);
		expect(result.error).toEqual("HTTP 403 10000: Authentication error");

		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));
		const failed = await cloudflareRequest("token", "GET", "/accounts/acc/rules/lists");
		expect(failed.success).toEqual(false);
		expect(failed.error).toContain("network down");
	});
});
