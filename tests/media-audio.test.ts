import { execFileSync, spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

// Voice notes, with files made by the real ffmpeg.
const h = vi.hoisted(() => ({ dir: "" }));

vi.mock("../src/lib/logger.js", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, logRepeated: vi.fn(), logMeasure: vi.fn() }));
vi.mock("../src/lib/redis/client.js", () => ({ initRedis: vi.fn(async () => ({})) }));
vi.mock("../src/lib/security/ips.js", () => ({ getClientInfo: () => ({ ip: "test" }) }));
vi.mock("../src/lib/moderation/core.js", () => ({ moderateFile: vi.fn(async () => true) }));
vi.mock("../src/lib/config/core.js", () => ({ getConfig: () => h.dir + "/", isModuleEnabled: () => true, initGlobalConfig: vi.fn() }));
vi.mock("../src/lib/database/core.js", async () => {
	const { fileTypes } = await import("../src/interfaces/media.js");
	return { connect: vi.fn(), dbSelect: vi.fn(), dbUpdate: vi.fn(), dbDelete: vi.fn(), dbMultiSelect: vi.fn(async () => fileTypes.map(type => ({ original_mime: type.originalMime }))) };
});

import { getFileMimeType, plainMime } from "../src/lib/media.js";

const SOUND = ["-f", "lavfi", "-i", "sine=440:duration=1"];
const PICTURE = ["-f", "lavfi", "-i", "testsrc=duration=1:size=64x64:rate=5"];
const make = (name: string, args: string[]): Buffer => {
	const file = path.join(h.dir, name);
	execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args, file]);
	const bytes = fs.readFileSync(file);
	fs.rmSync(file);
	return bytes;
};
const typeOf = (buffer: Buffer, mimetype: string) => getFileMimeType({ buffer, mimetype } as Express.Multer.File);

describe.skipIf(spawnSync("ffmpeg", ["-version"]).status !== 0)("voice notes", () => {
	beforeAll(() => { h.dir = fs.mkdtempSync(path.join(os.tmpdir(), "nc-audio-")); });
	afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }); });

	test("m4a, ogg and webm are taken as audio, whatever the client says", async () => {
		expect(await typeOf(make("a.m4a", [...SOUND, "-c:a", "aac"]), "audio/x-m4a")).toBe("audio/mp4");
		expect(await typeOf(make("b.mp4", [...SOUND, "-c:a", "aac"]), "audio/mp4")).toBe("audio/mp4");
		expect(await typeOf(make("c.ogg", [...SOUND, "-c:a", "libopus"]), "")).toBe("audio/ogg");
		expect(await typeOf(make("d.webm", [...SOUND, "-c:a", "libopus"]), "audio/webm;codecs=opus")).toBe("audio/webm");
	});

	test("a video that says it is audio is still a video", async () => {
		expect(await typeOf(make("e.webm", [...PICTURE, "-c:v", "libvpx"]), "audio/webm")).toBe("video/webm");
		expect(await typeOf(make("f.m4a", [...SOUND, ...PICTURE, "-c:a", "aac", "-c:v", "mpeg4", "-f", "mp4", "-brand", "M4A "]), "audio/mp4")).toBe("video/mp4");
	});

	test("an audio that can't be read is refused, and nothing is left behind", async () => {
		expect(await typeOf(make("g.ogg", [...SOUND, "-c:a", "libopus"]).subarray(0, 40), "audio/ogg")).toBe("");
		expect(fs.readdirSync(h.dir)).toEqual([]);
	});

	test("one name for each type", () => {
		expect(plainMime("audio/ogg; codecs=opus")).toBe("audio/ogg");
		expect(plainMime("audio/x-m4a")).toBe("audio/mp4");
		expect(plainMime("image/png")).toBe("image/png");
	});
});
