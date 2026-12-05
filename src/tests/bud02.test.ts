import { describe, test, expect, vi } from "vitest";

// Unit tests: no running server or database needed. The media helpers are mocked.
vi.mock("../lib/media.js", () => ({
	getFileUrl: (filename: string) => `https://cdn.example.com/${filename}`,
	getMimeType: vi.fn(async () => undefined),
}));
vi.mock("../lib/nostr/NIP94.js", () => ({ PrepareNIP94_event: vi.fn(async () => ({ tags: [] })) }));

import { getBlobFilename, getBlobType, prepareBlobDescriptor } from "../lib/blossom/BUD02.js";
import { FileData } from "../interfaces/media.js";

const original = "a".repeat(64);
const converted = "b".repeat(64);

const fileData = (overrides: Partial<FileData>): FileData => ({
	filename: `${original}.webp`, fileid: "1", filesize: 10, pubkey: "", width: 1, height: 1, media_type: "media",
	originalmime: "", mimetype: "", outputoptions: "", originalhash: original, hash: original, url: "", magnet: "",
	blurhash: "", status: "success", description: "", processing_url: "", conversionInputPath: "", conversionOutputPath: "",
	date: 0, no_transform: true, newFileDimensions: "", transaction_id: "", payment_request: "", visibility: 1, nsfw: 0,
	tenant: "example.com", ...overrides,
});

describe("BUD-02 blob descriptor", () => {

	test("blob filename is the hash plus the stored extension", () => {
		expect(getBlobFilename(converted, `${original}.webp`)).toEqual(`${converted}.webp`);
		expect(getBlobFilename(original, `${original}.tar.gz`)).toEqual(`${original}.gz`);
		expect(getBlobFilename(original, original)).toEqual(`${original}.bin`);
	});

	test("type falls back to application/octet-stream", () => {
		expect(getBlobType("image/webp")).toEqual("image/webp");
		expect(getBlobType("", "image/png")).toEqual("image/png");
		expect(getBlobType("", undefined, null)).toEqual("application/octet-stream");
		expect(getBlobType()).toEqual("application/octet-stream");
	});

	test("a transformed blob is described and addressed by its final hash", async () => {
		const descriptor = await prepareBlobDescriptor(fileData({ hash: converted, no_transform: false, mimetype: "image/webp" }));
		expect(descriptor.sha256).toEqual(converted);
		expect(descriptor.url).toEqual(`https://cdn.example.com/${converted}.webp`);
		expect(descriptor.type).toEqual("image/webp");
	});

	test("unknown type is application/octet-stream in the descriptor", async () => {
		const descriptor = await prepareBlobDescriptor(fileData({ filename: `${original}.xyz` }));
		expect(descriptor.type).toEqual("application/octet-stream");
		expect(descriptor.url).toEqual(`https://cdn.example.com/${original}.xyz`);
	});

});
