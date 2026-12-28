import http from "http";
import type { AddressInfo } from "net";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/config/core.js", () => ({ getConfig: () => 1 }));
vi.mock("../src/lib/logger.js", () => ({ logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } }));
vi.mock("../src/lib/security/ips.js", () => ({ getClientInfo: () => ({ ip: "127.0.0.1" }), isIpAllowed: async () => ({ banned: false }) }));

const { multipartUploadMiddleware } = await import("../src/lib/middleware/upload.js");

const start = Buffer.from('--b\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n');
const file = Buffer.alloc(200000, 7);
const end = Buffer.from("\r\n--b--\r\n");

describe("multipart uploads", () => {
	let server: http.Server;
	const uncaught: unknown[] = [];
	const heard = (error: unknown): void => { uncaught.push(error); };

	beforeAll(async () => {
		process.on("uncaughtException", heard);
		const app = express();
		app.post("/", multipartUploadMiddleware(), (req, res) => { res.send({ size: (req.files as { size: number }[])[0].size }); });
		await new Promise<void>(done => { server = app.listen(0, done); });
	});
	afterAll(() => { process.off("uncaughtException", heard); server.close(); });

	const post = (body: Buffer): Promise<{ status: number; body: any }> => new Promise((done, fail) => {
		const request = http.request({ port: (server.address() as AddressInfo).port, method: "POST", headers: { "content-type": "multipart/form-data; boundary=b", "content-length": body.length } }, response => {
			let text = "";
			response.on("data", part => { text += part; });
			response.on("end", () => done({ status: response.statusCode || 0, body: JSON.parse(text) }));
		});
		request.on("error", fail);
		request.end(body);
	});

	it("takes a complete one", async () => {
		expect(await post(Buffer.concat([start, file, end]))).toEqual({ status: 200, body: { size: file.length } });
	});

	it("refuses one cut inside the file and goes on", async () => {
		expect((await post(Buffer.concat([start, file]))).status).toBe(400);
		await new Promise(done => setTimeout(done, 200));
		expect(uncaught).toEqual([]);
		expect((await post(Buffer.concat([start, file, end]))).status).toBe(200);
	});

	it("refuses one cut inside a field", async () => {
		expect((await post(Buffer.from('--b\r\nContent-Disposition: form-data; name="caption"\r\n\r\nhal'))).status).toBe(400);
		expect(uncaught).toEqual([]);
	});

	it("still says when the file is too large", async () => {
		expect((await post(Buffer.concat([start, Buffer.alloc(1100000, 7), end]))).status).toBe(413);
	});
});
