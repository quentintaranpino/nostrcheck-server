import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { PER_SIGNATURE, listFiles, mergeFiles, mirrorFiles, planFiles, sourceUrl } from "../src/client/lib/bring-files.js";
import type { Remote } from "../src/client/lib/bring-files.js";

const sk = generateSecretKey();
const me = getPublicKey(sk);
const hash = (n: number) => n.toString(16).padStart(64, "0");
const file = (n: number, size = 100, urls = [`https://a.com/${hash(n)}`]): Remote => ({ sha256: hash(n), size, uploaded: n, urls });
const blob = (n: number, host = "a.com") => ({ sha256: hash(n), size: 100, uploaded: n, url: `https://${host}/${hash(n)}.jpg` });
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(data), { status, headers });
const go = () => new AbortController().signal;

let calls: { url: string, options: any }[] = [];
const serve = (answer: (url: string, options: any, call: number) => Response | Promise<Response>) => {
	calls = [];
	vi.stubGlobal("fetch", async (url: string, options: any = {}) => { calls.push({ url, options }); return answer(url, options, calls.length); });
};
beforeEach(() => { vi.stubGlobal("location", { hostname: "nostrcheck.me", protocol: "https:", origin: "https://nostrcheck.me" }); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("where a file comes from", () => {
	it("never sends this server to a private address or a file with another name", () => {
		const usual = `https://a.com/${hash(1)}`;
		expect(sourceUrl("https://a.com", hash(1), `https://cdn.b.com/${hash(1)}.png`)).toBe(`https://cdn.b.com/${hash(1)}.png`);
		for (const url of [`http://127.0.0.1/${hash(1)}`, `http://10.0.0.1/${hash(1)}`, `http://8.8.8.8/${hash(1)}`, `http://[::1]/${hash(1)}`, `http://localhost/${hash(1)}`, `file:///${hash(1)}`, "https://a.com/photo.png", `https://a.com/${hash(2)}/${hash(1)}`, undefined]) expect(sourceUrl("https://a.com", hash(1), url)).toBe(usual);
	});
});

describe("lists of other servers", () => {
	it("follows the pages until there is nothing new", async () => {
		const all = Array.from({ length: 25 }, (_, i) => blob(25 - i));
		serve(url => { const cursor = new URL(url).searchParams.get("cursor"); const from = cursor ? all.findIndex(b => b.sha256 == cursor) + 1 : 0; return json(all.slice(from, from + 10)); });
		const listed = await listFiles("https://a.com", me, "token", go());
		expect([listed.files.length, listed.problem, calls.length]).toEqual([25, "", 4]);
		expect(calls[0].options.headers.Authorization).toBe("Nostr token");
	});
	it("asks a server without pages only twice", async () => {
		serve(() => json([blob(1), { sha256: "bad" }, null]));
		expect((await listFiles("https://a.com", me, "", go())).files.length).toBe(1);
		expect(calls.length).toBe(2);
	});
	it("tries without the permission when that is what fails", async () => {
		serve((_url, options) => { if (options.headers.Authorization) throw new TypeError("preflight"); return json([blob(1)]); });
		expect(await listFiles("https://a.com", me, "token", go())).toMatchObject({ problem: "", files: [{ sha256: hash(1) }] });
	});
	it("says why a list can't be read", async () => {
		const problem = async (answer: Parameters<typeof serve>[0]) => { serve(answer); return (await listFiles("https://a.com", me, "token", go())).problem; };
		expect(await problem((_url, options) => { if (options.mode == "no-cors") return json(""); throw new TypeError("cors"); })).toContain("other websites");
		expect(await problem(() => { throw new TypeError("down"); })).toBe("It did not answer");
		expect(await problem(() => json({}, 404))).toBe("It does not offer a list of files");
		expect(await problem(() => json("hello"))).toBe("It does not offer a list of files");
		expect(await problem(() => json({}, 401, { "X-Reason": "members only" }))).toBe("It refused to show your files: members only");
		expect(await problem(() => json({}, 500))).toContain("500");
		serve((_url, _options, call) => call == 1 ? json([blob(1)]) : json({}, 500));
		expect(await listFiles("https://a.com", me, "", go())).toMatchObject({ problem: "It stopped answering half way", files: [{ sha256: hash(1) }] });
	});
});

describe("what to bring", () => {
	it("joins the same file from two servers", () => {
		const merged = mergeFiles([[file(1), file(2)], [file(1, 150, [`https://b.com/${hash(1)}`])]]);
		expect(merged.map(f => [f.sha256, f.urls.length, f.size])).toEqual([[hash(2), 1, 100], [hash(1), 2, 150]]);
	});
	it("leaves out what is here, what costs, what is too big and what doesn't fit", () => {
		const files = [file(6), file(5, 5000), file(4, 300), file(3), file(2, 250), file(1)];
		const missing = { files: [6, 5, 4, 2, 1].map(n => ({ sha256: hash(n), sats: n == 6 ? 7 : 0 })), room: 450, maxSize: 1000, perMinute: 10 };
		const plan = planFiles(files, missing);
		expect(plan.bring.map(f => f.sha256)).toEqual([hash(4), hash(1)]);
		expect(plan).toMatchObject({ bytes: 400, here: 1, paid: { files: 1, sats: 7 }, tooBig: 1, noRoom: { files: 1, bytes: 250 } });
		expect(planFiles(files, { ...missing, room: null }).bring.length).toBe(3);
		// Again with everything here: nothing left to do.
		expect(planFiles(files, { ...missing, files: [] })).toMatchObject({ bring: [], here: 6 });
	});
});

describe("copying", () => {
	const run = async (files: Remote[], signal = go()) => {
		const signed: string[][][] = [];
		const seen: [string, string][] = [];
		const done = mirrorFiles(files, { signal, retrySeconds: 0, sign: async tags => { signed.push(tags); return `token${signed.length}`; }, onFile: (f, problem) => seen.push([f.sha256, problem]) });
		return { signed, seen, done };
	};

	it("signs once for many files, for this server only, within what a header takes", async () => {
		serve(() => json({}, 201));
		const files = Array.from({ length: PER_SIGNATURE + 5 }, (_, i) => file(i + 1));
		const { signed, seen, done } = await run(files);
		await done;
		expect([seen.length, signed.length]).toEqual([files.length, 2]);
		expect(signed[0].filter(t => t[0] == "x").map(t => t[1])).toEqual(files.slice(0, PER_SIGNATURE).map(f => f.sha256));
		expect(signed[0]).toContainEqual(["server", "nostrcheck.me"]);
		expect(signed[0]).toContainEqual(["t", "upload"]);
		expect(btoa(JSON.stringify(finalizeEvent({ kind: 24242, created_at: 1, tags: signed[0], content: "Bring 60 files from my other servers" }, sk))).length).toBeLessThan(7500);
		expect(calls[0].options.headers["X-Upload-Free"]).toBe("1");
	});
	it("tries the other server, and goes on after a file that fails", async () => {
		serve((_url, options) => { const url = JSON.parse(options.body).url; return url.startsWith("https://a.com") ? json({}, 502) : url.includes(hash(3)) ? json({}, 415, { "X-Reason": "Filetype not allowed" }) : json({}, 201); });
		const { seen, done } = await run([file(1, 1, [`https://a.com/${hash(1)}`, `https://b.com/${hash(1)}`]), file(2), file(3, 1, [`https://b.com/${hash(3)}`]), file(4, 1, [`https://b.com/${hash(4)}`])]);
		await done;
		expect(seen.map(s => s[1])).toEqual(["", "The other server did not give the file", "Filetype not allowed", ""]);
	});
	it("stops on a payment or without space, and says so", async () => {
		for (const [status, reason] of [[402, "This file costs 12 sats"], [413, "Storage full: 1 GB of 1 GB used."]] as const) {
			serve(() => json({}, status, { "X-Reason": reason }));
			const { done } = await run([file(1), file(2)]);
			await expect(done).rejects.toThrow(reason.replace(/\.$/, ""));
			expect(calls.length).toBe(1);
		}
		serve(() => json({}, 413, { "X-Reason": "Mirrored blob exceeds the server size limit" }));
		const { seen, done } = await run([file(1), file(2)]);
		await done;
		expect(seen.length).toBe(2);
	});
	it("waits its turn on 429, signs again when the permission is spent, and survives a lost answer", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 5000 });
		serve((_url, _options, call) => {
			if (call == 1) return json({}, 429, { "Retry-After": "2" });
			if (call == 2) throw new TypeError("lost");
			if (call == 3) return json({}, 401, { "X-Reason": "Auth event already used, sign a new one" });
			return json({}, 200);
		});
		const { signed, seen, done } = await run([file(1), file(2)]);
		await done;
		expect([signed.length, seen.map(s => s[1]), calls.length]).toEqual([2, ["", ""], 5]);
		expect(calls[3].options.headers.Authorization).toBe("Nostr token2");
	});
	it("ends quietly when it is stopped", async () => {
		const control = new AbortController();
		serve(() => { control.abort(); return json({}, 201); });
		const { seen, done } = await run([file(1), file(2)], control.signal);
		await done;
		expect(seen.length).toBe(1);
	});
});
