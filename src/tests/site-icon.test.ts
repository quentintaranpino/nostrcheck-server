import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import sharp from "sharp";
import { siteIconFiles } from "../interfaces/appearance.js";
import { removeSiteImage, saveSiteImage } from "../lib/frontend/site-images.js";
import { svgProblem } from "../lib/frontend/svg.js";

vi.mock("../lib/config/core.js", () => ({ getConfig: () => undefined }));

const RESOURCES = path.resolve("./src/pages/static/resources");
const TENANT = "icon-test.invalid";
const folder = path.join(RESOURCES, "tenants", TENANT);
const shipped = path.join(RESOURCES, "favicon.svg");
const KEY = "appearance.site.icon";

describe("the icon of the browser tab", () => {
	let siteIconSvg: (tenant: string) => string | null;
	beforeAll(async () => { ({ siteIconSvg } = await import("../lib/frontend/look.js")); });
	afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

	it("comes as a drawing for light and dark that could also be uploaded", () => {
		const file = fs.readFileSync(shipped);
		expect(svgProblem(file)).toBe("");
		expect(file.toString()).toContain("prefers-color-scheme: dark");
	});
	it("keeps an uploaded SVG as it came, with the PNG ones", async () => {
		const file = fs.readFileSync(shipped);
		expect(await saveSiteImage(KEY, folder, file, 1e8)).toBe("");
		expect(fs.readdirSync(folder).sort()).toEqual([...siteIconFiles].sort());
		expect(fs.readFileSync(path.join(folder, "favicon.svg")).equals(file)).toBe(true);
		expect(siteIconSvg(TENANT)).toBe(path.join(folder, "favicon.svg"));
		// The tab has no background, the one of the phone does.
		expect((await sharp(path.join(folder, "favicon-32x32.png")).stats()).isOpaque).toBe(false);
		expect((await sharp(path.join(folder, "apple-touch-icon.png")).stats()).isOpaque).toBe(true);
	});
	it("gives no SVG to a site that uploaded a PNG after", async () => {
		await saveSiteImage(KEY, folder, fs.readFileSync(shipped), 1e8);
		const png = await sharp({ create: { width: 512, height: 512, channels: 3, background: "#00ff00" } }).png().toBuffer();
		expect(await saveSiteImage(KEY, folder, png, 1e8)).toBe("");
		expect(siteIconSvg(TENANT)).toBeNull();
		await removeSiteImage(KEY, folder);
		expect(siteIconSvg(TENANT)).not.toBeNull();
	});
	it("doesn't leave the folder of images", () => {
		expect(siteIconSvg("../../..")).toBe(siteIconSvg(""));
	});
});
