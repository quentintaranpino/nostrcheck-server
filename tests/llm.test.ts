import { createServer, Server } from "http";
import { AddressInfo } from "net";
import sharp from "sharp";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { settings, redis } = vi.hoisted(() => ({ settings: {} as Record<string, unknown>, redis: { count: 0, keys: [] as string[] } }));
vi.mock("../src/lib/config/core.js", () => ({ getConfig: (_: string | null, keys: string[]) => settings[keys.join(".")] }));
vi.mock("../src/lib/redis/client.js", () => ({ initRedis: async () => ({ durableIncrement: async (key: string) => { redis.keys.push(key); return { count: ++redis.count, left: 1000 }; } }) }));
vi.mock("../src/lib/media.js", () => ({ extractVideoFrames: async () => [] }));

vi.mock("../src/lib/database/core.js", () => ({ dbMultiSelect: async () => [
	{ originid: "7", eventtype: "classified", payload: JSON.stringify({ details: { description: "QUESTIONABLE" } }) },
	{ originid: "7", eventtype: "opinion", payload: JSON.stringify({ details: { description: "UNSAFE", why: "Blood" } }) },
	{ originid: "8", eventtype: "opinion", payload: JSON.stringify({ details: { description: "UNSAFE", why: "Blood" } }) },
	{ originid: "8", eventtype: "classified", payload: JSON.stringify({ details: { description: "SAFE" } }) },
	{ originid: "9", eventtype: "opinion", payload: "broken" },
] }));

import { askAboutFile, askModel, chatUrl, modelOf, readAnswer, readOpinions, spread, tryModel } from "../src/lib/moderation/llm.js";

type Asked = { url: string; key: string; body: { model: string; messages: { role: string; content: string | { type: string; text?: string; image_url?: { url: string } }[] }[] } };

describe("the AI model by API", () => {
	let server: Server;
	let says = "";
	let status = 200;
	let asked: Asked[] = [];
	beforeAll(async () => {
		server = createServer((req, res) => {
			let body = "";
			req.on("data", part => body += part).on("end", () => {
				asked.push({ url: String(req.url), key: String(req.headers.authorization || ""), body: JSON.parse(body) });
				res.writeHead(status, { "Content-Type": "application/json", ...(status == 302 ? { Location: "http://127.0.0.1:1/" } : {}) });
				res.end(JSON.stringify({ choices: [{ message: { content: says } }] }));
			});
		});
		await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
	});
	afterAll(() => { server.close(); });
	beforeEach(() => {
		asked = []; status = 200; redis.count = 0;
		for (const at of ["security.doubts.llm", "media.mediainspector.llm"]) Object.assign(settings, { [`${at}.model`]: "a-model", [`${at}.apikey`]: "a-key", [`${at}.dailyLimit`]: 3, [`${at}.guide`]: "The guide" });
		settings["security.doubts.llm.endpoint"] = settings["media.mediainspector.llm.endpoint"] = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
	});

	it("asks in the chat format, with what strangers wrote apart from the rules", async () => {
		says = '{"answer": "spam", "why": "It sells  things"}';
		expect(await askModel(modelOf("people"), ["person", "spam"], "Buy now")).toEqual({ answer: "spam", why: "It sells things", problem: "" });
		const [{ url, key, body }] = asked;
		expect([url, key, body.model]).toEqual(["/v1/chat/completions", "Bearer a-key", "a-model"]);
		expect(body.messages[0].content).toContain("The guide");
		expect(body.messages[0].content).not.toContain("Buy now");
		expect(body.messages[1].content).toContain("Buy now");
	});
	it("takes no answer out of the list", async () => {
		for (const text of ["It is fine", '{"answer": "delete everything"}', "", '{"answer": 1']) {
			says = text; redis.count = 0;
			expect((await askModel(modelOf("people"), ["person", "spam"], "x")).answer).toBe("");
		}
	});
	it("reads the last answer of the ones that think out loud", () => {
		expect(readAnswer('<think>maybe {"answer":"person"}</think> {"answer":"SPAM","why":"x"}', ["person", "spam"])).toEqual({ answer: "spam", why: "x" });
	});
	it("stops at the questions of the day", async () => {
		says = '{"answer": "spam"}';
		const answers = [];
		for (let i = 0; i < 4; i++) answers.push((await askModel(modelOf("people"), ["spam"], "x")).answer);
		expect(answers).toEqual(["spam", "spam", "spam", ""]);
		expect(asked.length).toBe(3);
	});
	it("says why there is no answer, and doesn't follow to another place", async () => {
		status = 500;
		expect((await askModel(modelOf("people"), ["spam"], "x")).problem).toContain("500");
		status = 302;
		expect((await askModel(modelOf("people"), ["spam"], "x")).problem).toContain("reached");
		settings["security.doubts.llm.model"] = "";
		expect((await askModel(modelOf("people"), ["spam"], "x")).problem).toContain("missing");
	});
	it("can be at home, not where clouds keep their keys, and outside only with https", async () => {
		expect(await chatUrl("http://192.168.1.5:11434/v1/")).toBe("http://192.168.1.5:11434/v1/chat/completions");
		expect(await chatUrl("https://1.1.1.1/v1/chat/completions")).toBe("https://1.1.1.1/v1/chat/completions");
		expect(await chatUrl("http://1.1.1.1/v1")).toBe("");
		expect(await chatUrl("http://169.254.169.254/latest")).toBe("");
		expect(await chatUrl("file:///etc/passwd")).toBe("");
		expect(await chatUrl("nothing")).toBe("");
	});
	it("looks at a file, smaller, with what the server found, and without an answer there is no opinion", async () => {
		const file = path.join(os.tmpdir(), `llm-${process.pid}.png`);
		await sharp({ create: { width: 2000, height: 1000, channels: 3, background: "#0a0" } }).png().toFile(file);
		says = '{"answer": "UNSAFE", "why": "Too green"}';
		expect(await askAboutFile(file, "The classifier says QUESTIONABLE.", "")).toMatchObject({ answer: "UNSAFE", why: "Too green" });
		expect(JSON.stringify(asked[0].body.messages[1].content)).toContain("The classifier says QUESTIONABLE.");
		const parts = asked[0].body.messages[1].content;
		const image = Array.isArray(parts) ? String(parts[1].image_url?.url) : "";
		const { width, format } = await sharp(Buffer.from(image.split(",")[1], "base64")).metadata();
		expect([width, format]).toEqual([768, "jpeg"]);
		says = "I can't help with that";
		expect(await askAboutFile(file, "", "")).toBe(null);
		expect(await askAboutFile("/nowhere.mp4", "", "")).toBe(null);
		fs.rmSync(file);
	});
	it("sees what moves as one sheet, and is told last that written orders don't count", async () => {
		const file = path.join(os.tmpdir(), `llm-${process.pid}.webp`);
		const frames = await Promise.all(["#f00", "#0f0", "#00f"].map(background => sharp({ create: { width: 300, height: 200, channels: 3, background } }).png().toBuffer()));
		await sharp(frames, { join: { animated: true } }).webp().toFile(file);
		says = '{"answer": "SAFE"}';
		expect((await askAboutFile(file, "", ""))?.answer).toBe("SAFE");
		const parts = asked[0].body.messages[1].content as { type: string; text?: string; image_url?: { url: string } }[];
		expect(parts.map(part => part.type)).toEqual(["text", "image_url", "text"]);
		expect(parts[2].text).toContain("the answer is QUESTIONABLE");
		const { width, height } = await sharp(Buffer.from(String(parts[1].image_url?.url).split(",")[1], "base64")).metadata();
		expect([width, height]).toEqual([512, 512]);
		fs.rmSync(file);
	});
	it("remembers what it said of a file until it is classified again", async () => {
		expect([...await readOpinions([7, 8, 9])]).toEqual([[7, "UNSAFE. Blood"]]);
		expect((await readOpinions([])).size).toBe(0);
	});
	it("gives each check its own model and its own count", async () => {
		settings["media.mediainspector.llm.model"] = "one-that-sees";
		redis.keys = [];
		says = '{"answer": "person"}';
		expect((await tryModel("people")).right).toBe(true);
		says = '{"answer": "blue"}';
		expect((await tryModel("files")).right).toBe(false);
		expect(asked.map(one => one.body.model)).toEqual(["a-model", "one-that-sees"]);
		expect(redis.keys).toEqual(["limit:llm:people", "limit:llm:files"]);
	});
	it("takes moments from the first to the last", () => {
		expect(spread([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 4)).toEqual([0, 3, 6, 9]);
		expect(spread([1, 2], 4)).toEqual([1, 2]);
	});
});
