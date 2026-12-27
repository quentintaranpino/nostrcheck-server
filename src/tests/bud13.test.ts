import { describe, test, expect, vi } from "vitest";
import dns from "dns";

// Unit tests: no running server or database needed.
vi.mock("../lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../lib/database/core.js", () => ({
	dbMultiSelect: vi.fn(async (_fields: string[], table: string) => table == "events"
		? [{ event_id: "e".repeat(64) }]
		: [{ tag_value: "https://blossom.example.org/" }, { tag_value: "not a url" }]),
}));

import { parseMirrorSources, resolveAuthorSources } from "../lib/blossom/BUD13.js";
import { mirrorFile } from "../lib/blossom/BUD04.js";
import { isPrivateIPv6 } from "../lib/security/urls.js";

const hash = "b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553";
const author = "ec4425ff5e9446080d2f70440188e3ca5d6da8713db7bdeef73d0ed54d9093f0";
const body = (text: string) => Buffer.from(text, "utf8");

describe("BUD-13 POST /<sha256> source list", () => {

	test("http(s) URLs, LF or CRLF, blank lines and ASCII whitespace ignored", () => {
		const result = parseMirrorSources(body(`  https://a.example/${hash}.pdf \r\n\r\nhttp://b.example/x\n`), hash);
		expect(result).toEqual({ status: "success", urls: [`https://a.example/${hash}.pdf`, "http://b.example/x"], authors: [] });
		const last = parseMirrorSources(body(`https://a.example/${hash}`), hash);
		expect(last.status).toEqual("success");
	});

	test("empty body is a 400", () => {
		expect(parseMirrorSources(body(""), hash)).toMatchObject({ status: "error", code: 400 });
		expect(parseMirrorSources(body(" \r\n\t\n"), hash)).toMatchObject({ status: "error", code: 400 });
		expect(parseMirrorSources({}, hash)).toMatchObject({ status: "error", code: 400 });
	});

	test("invalid UTF-8 is a 400", () => {
		expect(parseMirrorSources(Buffer.from([0x68, 0x74, 0xff, 0xfe]), hash)).toMatchObject({ status: "error", code: 400 });
		expect(parseMirrorSources("https://a.example/�", hash)).toMatchObject({ status: "error", code: 400 });
	});

	test("any malformed or unsupported line is a 400", () => {
		expect(parseMirrorSources(body(`https://a.example/${hash}\nftp://b.example/x`), hash)).toMatchObject({ status: "error", code: 400 });
		expect(parseMirrorSources(body("a.example/x"), hash)).toMatchObject({ status: "error", code: 400 });
		expect(parseMirrorSources(body(`blossom:${hash}`), hash)).toMatchObject({ status: "error", code: 400 });
		expect(parseMirrorSources(body(`blossom:${hash.toUpperCase()}.pdf`), hash)).toMatchObject({ status: "error", code: 400 });
		expect(parseMirrorSources(body(`blossom:${hash}.pdf?sz=-1`), hash)).toMatchObject({ status: "error", code: 400 });
		expect(parseMirrorSources(body(`blossom:${hash}.pdf?as=npub1xyz`), hash)).toMatchObject({ status: "error", code: 400 });
	});

	test("a blossom URI with another hash is a 409", () => {
		expect(parseMirrorSources(body(`blossom:${"a".repeat(64)}.pdf?xs=cdn.example.com`), hash)).toMatchObject({ status: "error", code: 409 });
	});

	test("xs hints become blob URLs, https before http; as hints are returned", () => {
		const result = parseMirrorSources(body(`blossom:${hash}.pdf?xs=cdn.example.com&xs=https://other.example&as=${author}&sz=184292`), hash);
		expect(result).toEqual({
			status: "success",
			urls: [`https://cdn.example.com/${hash}.pdf`, `http://cdn.example.com/${hash}.pdf`, `https://other.example/${hash}.pdf`],
			authors: [{ pubkey: author, file: `${hash}.pdf` }],
		});
	});

	test("a blossom URI with only as hints is valid and leaves resolution to the server list", () => {
		expect(parseMirrorSources(body(`blossom:${hash}.pdf?as=${author}`), hash)).toEqual({ status: "success", urls: [], authors: [{ pubkey: author, file: `${hash}.pdf` }] });
	});

	test("as hints resolve through the author's kind 10063 servers", async () => {
		expect(await resolveAuthorSources([{ pubkey: author, file: `${hash}.pdf` }])).toEqual([`https://blossom.example.org/${hash}.pdf`]);
	});

});

describe("BUD-04 mirror fetch", () => {

	test("non http(s) or unparseable urls are invalid", async () => {
		expect((await mirrorFile("ftp://example.com/x", 1024)).status).toEqual("invalid");
		expect((await mirrorFile("not a url", 1024)).status).toEqual("invalid");
	});

	test("private targets are refused before any request", async () => {
		expect((await mirrorFile("http://127.0.0.1/x", 1024)).status).toEqual("refused");
		expect((await mirrorFile("http://[::1]/x", 1024)).status).toEqual("refused");
		expect((await mirrorFile("http://169.254.169.254/latest/meta-data", 1024)).status).toEqual("refused");
		expect((await mirrorFile("http://localhost:3000/x", 1024)).status).toEqual("refused");
		expect((await mirrorFile("http://[::ffff:7f00:1]/x", 1024)).status).toEqual("refused");
		expect((await mirrorFile("http://[::ffff:a9fe:a9fe]/latest/meta-data", 1024)).status).toEqual("refused");
		expect((await mirrorFile("http://[64:ff9b::a00:1]/x", 1024)).status).toEqual("refused");
	});

	test("a domain that resolves to a private address is refused, but is not a probe", async () => {
		const lookup = vi.spyOn(dns, "lookup").mockImplementation(((_host: string, _options: unknown, callback: (err: null, addresses: dns.LookupAddress[]) => void) =>
			callback(null, [{ address: "192.168.1.155", family: 4 }])) as unknown as typeof dns.lookup);
		try {
			expect(await mirrorFile("https://blossom.example.org/x", 1024)).toMatchObject({ status: "refused", probe: false });
			expect(await mirrorFile("http://localhost:3000/x", 1024)).toMatchObject({ status: "refused", probe: true });
			expect(await mirrorFile("http://192.168.1.155/x", 1024)).toMatchObject({ status: "refused", probe: true });
		} finally {
			lookup.mockRestore();
		}
	});

	test("IPv6 forms carrying a private IPv4 are private", () => {
		for (const ip of ["::1", "::", "fe80::1", "fd00::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe",
			"::7f00:1", "::127.0.0.1", "64:ff9b::7f00:1", "64:ff9b::10.0.0.1", "2002:7f00:1::1", "2002:c0a8:101::", "[::ffff:10.1.2.3]", "not-an-ip"]) {
			expect(isPrivateIPv6(ip), ip).toBe(true);
		}
	});

	test("public IPv6 and IPv6 forms carrying a public IPv4 are not", () => {
		for (const ip of ["2606:4700:4700::1111", "2400:d400:11:19::2", "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::1"]) {
			expect(isPrivateIPv6(ip), ip).toBe(false);
		}
	});

	test("an expired deadline stops the mirror before any request", async () => {
		expect(await mirrorFile("https://example.com/x", 1024, AbortSignal.abort())).toEqual({ status: "unreachable", message: "Mirror timed out" });
	});

});
