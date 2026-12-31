import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { shrinkPicture } from "../src/lib/frontend/avatar.js";

describe("the picture in the menu", () => {
	it("is a small square copy", async () => {
		const big = await sharp({ create: { width: 900, height: 400, channels: 3, background: "#7c3aed" } }).png().toBuffer();
		const copy = await shrinkPicture(big);
		expect(copy).toMatch(/^data:image\/webp;base64,/);
		const { width, height } = await sharp(Buffer.from(copy.split(",")[1], "base64")).metadata();
		expect([width, height]).toEqual([64, 64]);
	});
	it("is empty when the file is not a picture", async () => {
		expect(await shrinkPicture(Buffer.from("<html>not found</html>"))).toBe("");
	});
});
