import { describe, test, expect, beforeAll } from "vitest";
import { generateSecretKey, finalizeEvent } from "nostr-tools";
import crypto from "crypto";
import sharp from "sharp";

const BASE = "http://localhost:3000";

// Using a fresh ArrayBuffer-backed Uint8Array so the value satisfies fetch's
// BodyInit / Blob part typing under @types/node >= 20 (Buffer<ArrayBufferLike> doesn't).
let png: Uint8Array<ArrayBuffer>;
let fileHash: string;

beforeAll(async () => {
	const buf = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 100, g: 150, b: 200, alpha: 1 } } }).png().toBuffer();
	const ab = new ArrayBuffer(buf.length);
	png = new Uint8Array(ab);
	png.set(buf);
	fileHash = crypto.createHash("sha256").update(png).digest("hex");
});

// Another client address, so these uploads don't eat the per-minute limit of the other tests.
const OWN_IP = { "X-Forwarded-For": "198.51.100.7" };

const authHeader = (event: unknown) => "Nostr " + Buffer.from(JSON.stringify(event)).toString("base64");

const signBud11 = (sk: Uint8Array, verb: string, extraTags: string[][] = [], expirationOffsetSec = 300) =>
	finalizeEvent(
		{
			kind: 24242,
			created_at: Math.floor(Date.now() / 1000),
			tags: [
				["t", verb],
				["expiration", String(Math.floor(Date.now() / 1000) + expirationOffsetSec)],
				...extraTags,
			],
			content: `${verb} test`,
		},
		sk,
	);

describe("Blossom upload auth (BUD-11 binding)", () => {

	test("Happy path with correct x tag; a repeat gets the file back until it is deleted", async () => {
		const sk = generateSecretKey();
		const url = `${BASE}/upload`;
		const event = signBud11(sk, "upload", [["x", fileHash]]);
		const header = authHeader(event);

		const first = await fetch(url, { method: "PUT", headers: { Authorization: header, "Content-Type": "image/png" }, body: png });
		expect([200, 201, 202]).toContain(first.status);

		const replay = await fetch(url, { method: "PUT", headers: { Authorization: header, "Content-Type": "image/png" }, body: png });
		expect(replay.status).toEqual(200);
		expect((await replay.json()).sha256).toEqual(fileHash);

		const remove = await fetch(`${BASE}/${fileHash}`, { method: "DELETE", headers: { Authorization: authHeader(signBud11(sk, "delete", [["x", fileHash]])) } });
		expect(remove.status).toEqual(200);
		const late = await fetch(url, { method: "PUT", headers: { Authorization: header, "Content-Type": "image/png" }, body: png });
		expect(late.status).toEqual(401);
	});

	test("A refused upload doesn't use up the token", async () => {
		const body = new TextEncoder().encode("plain text " + crypto.randomUUID());
		const hash = crypto.createHash("sha256").update(body).digest("hex");
		const header = authHeader(signBud11(generateSecretKey(), "upload", [["x", hash]]));
		const put = () => fetch(`${BASE}/upload`, { method: "PUT", headers: { Authorization: header, "Content-Type": "application/x-unknown", ...OWN_IP }, body });
		expect((await put()).status).toEqual(415);
		await new Promise(r => setTimeout(r, 100));
		expect((await put()).status).toEqual(415);
	});

	test("A token with two x tags uploads both blobs, repeats included", async () => {
		const make = async (r: number) => new Uint8Array(await sharp({ create: { width: 32, height: 32, channels: 3, background: { r, g: crypto.randomInt(256), b: crypto.randomInt(256) } } }).png().toBuffer());
		const blobs = [await make(10), await make(200)];
		const tags = blobs.map(b => ["x", crypto.createHash("sha256").update(b).digest("hex")]);
		const header = authHeader(signBud11(generateSecretKey(), "upload", tags));
		const put = (body: Uint8Array<ArrayBuffer>) => fetch(`${BASE}/upload`, { method: "PUT", headers: { Authorization: header, "Content-Type": "image/png", ...OWN_IP }, body });
		expect([200, 201]).toContain((await put(blobs[0])).status);
		expect([200, 201]).toContain((await put(blobs[1])).status);
		expect((await put(blobs[0])).status).toEqual(200);
		expect((await put(blobs[1])).status).toEqual(200);
	});

	test("created_at a few seconds ahead is accepted, a minute is not", async () => {
		const at = async (offset: number) => {
			const now = Math.floor(Date.now() / 1000);
			const event = finalizeEvent({ kind: 24242, created_at: now + offset, content: "Upload", tags: [["t", "upload"], ["x", fileHash], ["expiration", String(now + 300)]] }, generateSecretKey());
			return fetch(`${BASE}/upload`, { method: "HEAD", headers: { Authorization: authHeader(event), "X-SHA-256": fileHash, "X-Content-Type": "image/png", "X-Content-Length": "100" } });
		};
		expect((await at(20)).status).toEqual(200);
		const late = await at(60);
		expect(late.status).toEqual(401);
		expect(late.headers.get("x-reason")).toContain("server time");
	});

	test("Authorization: any scheme case, and a reason the client can act on", async () => {
		const head = (authorization: string) => fetch(`${BASE}/upload`, { method: "HEAD", headers: { Authorization: authorization, "X-SHA-256": fileHash, "X-Content-Type": "image/png", "X-Content-Length": "100" } });
		const token = authHeader(signBud11(generateSecretKey(), "upload", [["x", fileHash]])).split(" ")[1];
		expect((await head(`nostr ${token}`)).status).toEqual(200);
		expect((await head(`Bearer ${token}`)).headers.get("x-reason")).toContain("scheme");
		expect((await head("Nostr")).headers.get("x-reason")).toContain("Malformed");
		const other = finalizeEvent({ kind: 1, created_at: 1, content: "", tags: [] }, generateSecretKey());
		expect((await head(authHeader(other))).headers.get("x-reason")).toContain("kind: 1 ");
		// Tags quoted in the reason can't break the response header.
		const odd = await head(authHeader(signBud11(generateSecretKey(), "ñ\n🚀", [["x", fileHash]])));
		expect(odd.status).not.toEqual(500);
	});

	test("401 when x tag is missing on an upload", async () => {
		const sk = generateSecretKey();
		const url = `${BASE}/upload`;
		const event = signBud11(sk, "upload");
		const res = await fetch(url, { method: "PUT", headers: { Authorization: authHeader(event), "Content-Type": "image/png" }, body: png });
		expect(res.status).toEqual(401);
	});

	test("401 when x tag does not match blob", async () => {
		const sk = generateSecretKey();
		const url = `${BASE}/upload`;
		const event = signBud11(sk, "upload", [["x", "a".repeat(64)]]);
		const res = await fetch(url, { method: "PUT", headers: { Authorization: authHeader(event), "Content-Type": "image/png" }, body: png });
		expect(res.status).toEqual(401);
	});

	test("409 when X-SHA-256 does not match the body", async () => {
		const sk = generateSecretKey();
		const url = `${BASE}/upload`;
		const event = signBud11(sk, "upload", [["x", fileHash]]);
		const res = await fetch(url, { method: "PUT", headers: { Authorization: authHeader(event), "Content-Type": "image/png", "X-SHA-256": "a".repeat(64) }, body: png });
		expect(res.status).toEqual(409);
	});

	test("401 when event expiration is in the past", async () => {
		const sk = generateSecretKey();
		const url = `${BASE}/upload`;
		const event = signBud11(sk, "upload", [["x", fileHash]], -60);
		const res = await fetch(url, { method: "PUT", headers: { Authorization: authHeader(event), "Content-Type": "image/png" }, body: png });
		expect(res.status).toEqual(401);
	});

	test("HEAD /upload (pre-flight) passes auth when x tag is present even without a body", async () => {
		const sk = generateSecretKey();
		const url = `${BASE}/upload`;
		const event = signBud11(sk, "upload", [["x", fileHash]]);
		const res = await fetch(url, {
			method: "HEAD",
			headers: {
				Authorization: authHeader(event),
				"x-sha-256": fileHash,
				"x-content-length": String(png.length),
				"x-content-type": "image/png",
			},
		});
		expect(res.status).not.toEqual(401);
	});

	test("HEAD /upload is rejected when x tag is missing", async () => {
		const sk = generateSecretKey();
		const url = `${BASE}/upload`;
		const event = signBud11(sk, "upload");
		const res = await fetch(url, {
			method: "HEAD",
			headers: {
				Authorization: authHeader(event),
				"x-sha-256": fileHash,
				"x-content-length": String(png.length),
				"x-content-type": "image/png",
			},
		});
		expect(res.status).toEqual(401);
	});

});

describe("Blossom BUD-11 hardening (new rules)", () => {

	// DELETE now demands an `x` tag just like upload. Previously the delete endpoint
	// accepted any Blossom auth event with t=delete regardless of blob scoping.
	test("DELETE returns 401 when the Blossom auth event is missing the x tag", async () => {
		const sk = generateSecretKey();
		const url = `${BASE}/api/v2/media/${fileHash}`;
		const event = signBud11(sk, "delete");
		const res = await fetch(url, { method: "DELETE", headers: { Authorization: authHeader(event) } });
		expect(res.status).toEqual(401);
	});

	// The `x` tag in the auth event must include the blob hash that the URL refers
	// to. Signing `x: A` and sending DELETE /B should not authorise the second.
	test("DELETE returns 401 when the x tag does not match the URL blob hash", async () => {
		const sk = generateSecretKey();
		const otherHash = "a".repeat(64);
		const url = `${BASE}/api/v2/media/${fileHash}`;
		const event = signBud11(sk, "delete", [["x", otherHash]]);
		const res = await fetch(url, { method: "DELETE", headers: { Authorization: authHeader(event) } });
		expect(res.status).toEqual(401);
	});

	// BUD-11 `server` tag is optional, but when present MUST include the server's host.
	test("PUT /upload returns 401 when the server tag does not include this host", async () => {
		const sk = generateSecretKey();
		const url = `${BASE}/upload`;
		const event = signBud11(sk, "upload", [["x", fileHash], ["server", "some-other-domain.example"]]);
		const res = await fetch(url, { method: "PUT", headers: { Authorization: authHeader(event), "Content-Type": "image/png" }, body: png });
		expect(res.status).toEqual(401);
	});

	// HEAD /upload pre-flight declares the intended blob via X-SHA-256. The auth `x` tag
	// must include that same hash (BUD-11 cross-check) — mismatch is invalid auth (401).
	test("HEAD /upload returns 401 when X-SHA-256 header disagrees with the x tag", async () => {
		const sk = generateSecretKey();
		const url = `${BASE}/upload`;
		const event = signBud11(sk, "upload", [["x", fileHash]]);
		const res = await fetch(url, {
			method: "HEAD",
			headers: {
				Authorization: authHeader(event),
				"x-sha-256": "b".repeat(64),
				"x-content-length": String(png.length),
				"x-content-type": "image/png",
			},
		});
		expect(res.status).toEqual(401);
	});

});

describe("Blossom BUD-09 blob reports", () => {

	const REPORT_URL = `${BASE}/report`;

	const signReport = (sk: Uint8Array, xTags: string[][], content = "test report") =>
		finalizeEvent(
			{
				kind: 1984,
				created_at: Math.floor(Date.now() / 1000),
				tags: xTags,
				content,
			},
			sk,
		);

	test("Accepts a well-formed kind 1984 report event", async () => {
		const sk = generateSecretKey();
		const event = signReport(sk, [["x", fileHash, "spam"]], "test spam report");
		const res = await fetch(REPORT_URL, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(event),
		});
		expect(res.status).toEqual(200);
	});

	test("Rejects a non-1984 event with 400", async () => {
		const sk = generateSecretKey();
		const wrongKind = finalizeEvent({ kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [["x", fileHash]], content: "" }, sk);
		const res = await fetch(REPORT_URL, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(wrongKind),
		});
		expect(res.status).toEqual(400);
	});

	test("Rejects a 1984 event without any x tag with 400", async () => {
		const sk = generateSecretKey();
		const event = signReport(sk, [["e", "f".repeat(64)]], "missing x tag");
		const res = await fetch(REPORT_URL, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(event),
		});
		expect(res.status).toEqual(400);
	});

	test("Rejects a non-JSON body with 400", async () => {
		const res = await fetch(REPORT_URL, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: "not a json object",
		});
		expect(res.status).toEqual(400);
	});

});

describe("Blossom BUD-04 mirror SSRF guard", () => {

	// The /mirror endpoint fetches an arbitrary URL server-side. Without an SSRF
	// guard an attacker could ask the server to fetch the cloud metadata endpoint
	// (AWS / GCP / Azure at 169.254.169.254) or poke internal services. These
	// tests assert that the guard in `lib/security/urls.ts` refuses such URLs.
	// The mirror endpoint returns 400 when the fetch fails (empty file).

	const mirror = async (url: string): Promise<Response> => {
		const sk = generateSecretKey();
		const event = signBud11(sk, "upload", [["x", fileHash]]);
		return fetch(`${BASE}/mirror`, {
			method: "PUT",
			headers: { Authorization: authHeader(event), "Content-Type": "application/json" },
			body: JSON.stringify({ url }),
		});
	};

	test("refuses http://127.0.0.1 (IPv4 loopback literal)", async () => {
		const res = await mirror("http://127.0.0.1/anything");
		expect(res.status).toEqual(400);
	});

	test("refuses AWS / GCP metadata 169.254.169.254", async () => {
		const res = await mirror("http://169.254.169.254/latest/meta-data/");
		expect(res.status).toEqual(400);
	});

	test("refuses an RFC1918 private range", async () => {
		const res = await mirror("http://10.0.0.1/x");
		expect(res.status).toEqual(400);
	});

	test("refuses the IPv6 loopback ::1", async () => {
		const res = await mirror("http://[::1]/x");
		expect(res.status).toEqual(400);
	});

	test("refuses a non http(s) scheme (file://)", async () => {
		const res = await mirror("file:///etc/passwd");
		expect(res.status).toEqual(400);
	});

});

// Fresh PNG per test (different sha256) avoids dedup hits.
const makePng = async (r: number, g: number, b: number): Promise<{bytes: Uint8Array<ArrayBuffer>; sha256: string}> => {
	const buf = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r, g, b, alpha: 1 } } }).png().toBuffer();
	const ab = new ArrayBuffer(buf.length);
	const bytes = new Uint8Array(ab);
	bytes.set(buf);
	const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
	return { bytes, sha256 };
};

describe("BUD-02 BlobDescriptor shape (PUT /upload, no transform)", () => {

	test("Descriptor reports correct sha256, size, type, url for the served bytes", async () => {
		const sk = generateSecretKey();
		const { bytes, sha256 } = await makePng(11, 22, 33);
		const event = signBud11(sk, "upload", [["x", sha256]]);
		const res = await fetch(`${BASE}/upload`, { method: "PUT", headers: { Authorization: authHeader(event), "Content-Type": "image/png" }, body: bytes });
		expect([200, 201]).toContain(res.status);
		const body = await res.json();
		expect(body.sha256).toEqual(sha256);          // hash of the bytes we sent (no_transform)
		expect(typeof body.size).toEqual("number");   // BUD-02 size MUST be number
		expect(body.size).toEqual(bytes.length);
		expect(body.type).toEqual("image/png");
		expect(typeof body.url).toEqual("string");
		expect(body.url.length).toBeGreaterThan(0);
		expect(typeof body.uploaded).toEqual("number");
	});

	test("Descriptor URL is fetchable immediately (no async processing)", async () => {
		const sk = generateSecretKey();
		const { bytes, sha256 } = await makePng(44, 55, 66);
		const event = signBud11(sk, "upload", [["x", sha256]]);
		const upload = await fetch(`${BASE}/upload`, { method: "PUT", headers: { Authorization: authHeader(event), "Content-Type": "image/png" }, body: bytes });
		const body = await upload.json();
		const get = await fetch(body.url);
		expect(get.status).toEqual(200);
	});

});

describe("BUD-05 Media Optimization (PUT /media)", () => {

	test("Transform produces a descriptor whose sha256/size differ from the original (post-transform bytes)", async () => {
		const sk = generateSecretKey();
		const { bytes, sha256 } = await makePng(77, 88, 99);
		const event = signBud11(sk, "media", [["x", sha256]]);
		const res = await fetch(`${BASE}/media`, { method: "PUT", headers: { Authorization: authHeader(event), "Content-Type": "image/png" }, body: bytes });
		expect([200, 201]).toContain(res.status);
		const body = await res.json();
		// After transform, the served blob differs from the input — descriptor MUST reflect served bytes.
		expect(body.sha256).not.toEqual(sha256);
		expect(typeof body.size).toEqual("number");
		expect(body.size).not.toEqual(bytes.length);
		expect(typeof body.type).toEqual("string");
		expect(body.type.length).toBeGreaterThan(0);
	});

	test("Descriptor URL is fetchable immediately after PUT /media (sync flow)", async () => {
		const sk = generateSecretKey();
		const { bytes, sha256 } = await makePng(100, 110, 120);
		const event = signBud11(sk, "media", [["x", sha256]]);
		const upload = await fetch(`${BASE}/media`, { method: "PUT", headers: { Authorization: authHeader(event), "Content-Type": "image/png" }, body: bytes });
		expect([200, 201]).toContain(upload.status);
		const body = await upload.json();
		const get = await fetch(body.url);
		expect(get.status).toEqual(200);
	});

	// A server in development mode takes any verb.
	test.skipIf(process.env.SERVER_ENV != "production")("PUT /media refuses a t=upload token", async () => {
		const sk = generateSecretKey();
		const { bytes, sha256 } = await makePng(130, 140, 150);
		const event = signBud11(sk, "upload", [["x", sha256]]);
		const res = await fetch(`${BASE}/media`, { method: "PUT", headers: { Authorization: authHeader(event), "Content-Type": "image/png" }, body: bytes });
		expect(res.status).toEqual(401);
	});

});

describe("HEAD /media (BUD-05 pre-flight)", () => {

	test("HEAD /media with valid headers passes auth", async () => {
		const sk = generateSecretKey();
		const event = signBud11(sk, "media", [["x", fileHash]]);
		const res = await fetch(`${BASE}/media`, {
			method: "HEAD",
			headers: {
				Authorization: authHeader(event),
				"x-sha-256": fileHash,
				"x-content-length": String(png.length),
				"x-content-type": "image/png",
			},
		});
		expect(res.status).not.toEqual(401);
	});

	test("HEAD /media returns 401 when X-SHA-256 disagrees with x tag", async () => {
		const sk = generateSecretKey();
		const event = signBud11(sk, "media", [["x", fileHash]]);
		const res = await fetch(`${BASE}/media`, {
			method: "HEAD",
			headers: {
				Authorization: authHeader(event),
				"x-sha-256": "b".repeat(64),
				"x-content-length": String(png.length),
				"x-content-type": "image/png",
			},
		});
		expect(res.status).toEqual(401);
	});

});

describe("NIP-96 POST /api/v2/media", () => {

	const signNip98 = (sk: Uint8Array, url: string, method: string, payload: string) =>
		finalizeEvent({
			kind: 27235,
			created_at: Math.floor(Date.now() / 1000),
			tags: [
				["u", url],
				["method", method],
				["payload", payload],
			],
			content: "NIP-98 auth for upload test",
		}, sk);

	test("POST returns nip94_event with url and m tag describing the served bytes", async () => {
		const sk = generateSecretKey();
		const { bytes, sha256 } = await makePng(130, 140, 150);
		const url = `${BASE}/api/v2/media`;
		const event = signNip98(sk, url, "POST", sha256);
		const fd = new FormData();
		fd.append("file", new Blob([bytes], { type: "image/png" }), "test.png");
		const res = await fetch(url, {
			method: "POST",
			headers: { Authorization: authHeader(event) },
			body: fd,
		});
		// NIP-96 may return 200/201 (sync no-transform) or 202 (async legacy with processing_url)
		expect([200, 201, 202]).toContain(res.status);
		const body = await res.json();
		expect(body.nip94_event).toBeTruthy();
		expect(Array.isArray(body.nip94_event.tags)).toEqual(true);
		const urlTag = body.nip94_event.tags.find((t: string[]) => t[0] === "url");
		expect(urlTag).toBeTruthy();
		expect(typeof urlTag[1]).toEqual("string");
		expect(urlTag[1].length).toBeGreaterThan(0);
		const mTag = body.nip94_event.tags.find((t: string[]) => t[0] === "m");
		expect(mTag).toBeTruthy();
		expect(mTag[1]).toMatch(/^image\//);
	});

});

describe("PUT /media with a deferred answer (Prefer: respond-async)", () => {
	const IP = { "X-Forwarded-For": "198.51.100.23" };
	const picture = async () => new Uint8Array(await sharp({ create: { width: 900, height: 700, channels: 3, background: { r: crypto.randomInt(256), g: crypto.randomInt(256), b: crypto.randomInt(256) } } }).png().toBuffer());
	const sha = (bytes: Uint8Array) => crypto.createHash("sha256").update(bytes).digest("hex");
	const put = (bytes: Uint8Array<ArrayBuffer>, header: string, more: Record<string, string> = {}, path = "/media") =>
		fetch(`${BASE}${path}`, { method: "PUT", headers: { Authorization: header, "Content-Type": "image/png", ...IP, ...more }, body: bytes });

	test("Answers 202 with an address that ends in the descriptor", async () => {
		const bytes = await picture();
		const header = authHeader(signBud11(generateSecretKey(), "media", [["x", sha(bytes)]]));
		let res = await put(bytes, header, { Prefer: "respond-async" });
		expect(res.status).toEqual(202);
		expect(res.headers.get("preference-applied")).toEqual("respond-async");
		const job = res.headers.get("location") || "";
		expect(job).toMatch(/^\/processing\/[a-f0-9]{32}$/);
		for (let i = 0; i < 40 && res.status == 202; i++) {
			await new Promise(r => setTimeout(r, 250));
			res = await fetch(`${BASE}${job}`);
		}
		expect(res.status).toEqual(201);
		const descriptor = await res.json();
		const served = new Uint8Array(await (await fetch(`${BASE}/${descriptor.sha256}`)).arrayBuffer());
		expect(sha(served)).toEqual(descriptor.sha256);
		expect(descriptor.sha256).not.toEqual(sha(bytes));
	}, 20000);

	test("Without the header the answer is the descriptor, and /upload never defers", async () => {
		const [one, two] = [await picture(), await picture()];
		// One signature for both files and both endpoints, as the upload page does.
		const header = authHeader(signBud11(generateSecretKey(), "media", [["t", "upload"], ["x", sha(one)], ["x", sha(two)]]));
		const direct = await put(one, header);
		expect(direct.status).toEqual(201);
		expect((await direct.json()).url).toContain("http");
		const kept = await put(two, header, { Prefer: "respond-async" }, "/upload");
		expect(kept.status).toEqual(201);
		expect((await kept.json()).sha256).toEqual(sha(two));
	}, 20000);

	test("An address nobody was given is a 404", async () => {
		const res = await fetch(`${BASE}/processing/${"0".repeat(32)}`);
		expect(res.status).toEqual(404);
		expect(res.headers.get("x-reason")).toBeTruthy();
	});
});
