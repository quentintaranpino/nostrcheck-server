import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import { getConfig } from "../config/core.js";
import { lookCss, lookGrounds, readLook, type Look } from "./theme.js";
import { hasSiteImage } from "./site-images.js";

const TENANTS_BASE = path.resolve("./src/pages/static/resources/tenants");

type SiteLook = {
	look: Look;
	css: string;
	// Goes in the address of theme.css: a change shows on the next page, not when the cache expires.
	version: string;
	grounds: { dark: string, light: string };
};

// Working the colours out takes a moment, and the same few looks repeat.
const looks = new Map<string, SiteLook>();

/**
 * How the site looks on a domain, from its appearance settings.
 * @param hostname - Host of the request.
 */
const siteLook = (hostname: string): SiteLook => {
	const look = readLook(getConfig(getConfig("", ["multiTenancy"]) ? hostname : "", ["appearance"]));
	const key = JSON.stringify(look);
	const known = looks.get(key);
	if (known) return known;
	const css = lookCss(look);
	const result = { look, css, version: createHash("sha256").update(css).digest("hex").slice(0, 8), grounds: lookGrounds(look) };
	if (looks.size > 200) looks.clear();
	looks.set(key, result);
	return result;
};

/**
 * Changes when a logo, an icon or the cover of the domain does. They are cached
 * for hours under a fixed name, so the pages ask for them with this.
 * @param hostname - Host of the request.
 * @returns "?v=..." or "" while the site has the images it comes with.
 */
const siteImagesVersion = (hostname: string): string => {
	let newest = 0;
	for (const folder of ["global", hostname.toLowerCase()]) {
		if (!/^[a-z0-9.-]+$/.test(folder) || folder.includes("..")) continue;
		try { newest = Math.max(newest, fs.statSync(path.join(TENANTS_BASE, folder)).mtimeMs); } catch { /* it has none */ }
	}
	return newest == 0 ? "" : `?v=${Math.floor(newest).toString(36)}`;
};

// Size of a drawing or a PNG from its first bytes, null when it doesn't say.
const pictureSize = (bytes: Buffer): { width: number, height: number } | null => {
	if (bytes.length >= 24 && bytes.readUInt32BE(0) == 0x89504e47) return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
	const tag = /<svg\b[^>]*>/i.exec(bytes.toString("utf8"))?.[0] || "";
	const box = /\bviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(tag);
	const width = Number(box?.[1] || /\swidth\s*=\s*["']([\d.]+)/i.exec(tag)?.[1]), height = Number(box?.[2] || /\sheight\s*=\s*["']([\d.]+)/i.exec(tag)?.[1]);
	return width > 0 && height > 0 ? { width, height } : null;
};

interface SiteLogo { width: number }
const logos = new Map<string, SiteLogo>();

/**
 * The logo of the site as the bar shows it.
 * @param hostname - Host of the request.
 * @param ground - The theme it is for.
 * @param height - How high it is shown.
 * @returns Its width, so the menu doesn't move when it arrives (0 when the file doesn't say its size).
 */
const siteLogo = (hostname: string, ground: "light" | "dark", height: number): SiteLogo => {
	const tenant = getConfig("", ["multiTenancy"]) && /^[a-z0-9.-]+$/i.test(hostname) && !hostname.includes("..") ? hostname.toLowerCase() : "";
	const key = `${tenant} ${ground} ${height} ${siteImagesVersion(hostname)}`;
	const known = logos.get(key);
	if (known) return known;

	// Same order as getResource (lib/frontend.ts).
	const name = `appearance-server-logo-${ground}`;
	const files = [...(tenant ? [tenant] : []), "global"].flatMap(folder => ["svg", "png"].map(extension => path.join(TENANTS_BASE, folder, `${name}.${extension}`)));
	let logo: SiteLogo = { width: 0 };
	for (const file of [...files, path.join(TENANTS_BASE, "..", `${name}.default.png`)]) {
		let bytes: Buffer;
		try { bytes = fs.readFileSync(file); } catch { continue; }
		const size = pictureSize(bytes);
		logo = { width: size ? Math.round(size.width * height / size.height) : 0 };
		break;
	}
	if (logos.size > 200) logos.clear();
	logos.set(key, logo);
	return logo;
};

/**
 * The icon of a site as an SVG. The first folder with an icon decides: a site that
 * uploaded a PNG has none, and must not get the drawing of the server instead.
 * @param tenant - Domain with images of its own, "" for the global ones.
 * @returns Its path, null when the icon is only in PNG.
 */
const siteIconSvg = (tenant: string): string | null => {
	const folders = [tenant, "global"].filter(folder => /^[a-z0-9.-]+$/i.test(folder) && !folder.includes("..")).map(folder => path.join(TENANTS_BASE, folder.toLowerCase()));
	const own = folders.find(folder => hasSiteImage("appearance.site.icon", folder));
	const file = path.resolve(own || path.join(TENANTS_BASE, ".."), "favicon.svg");
	return fs.existsSync(file) ? file : null;
};

/**
 * Whether a page can link the SVG icon.
 * @param hostname - Host of the request.
 * @returns True when the site has one.
 */
const hasIconSvg = (hostname: string): boolean => siteIconSvg(getConfig("", ["multiTenancy"]) ? hostname : "") != null;

/**
 * Whether the image of a setting was uploaded, and isn't the one the server comes with.
 * @param key - Setting the image belongs to.
 * @param domain - The domain, null for the global settings.
 * @returns True when there is one in its folder.
 */
const hasUploadedImage = (key: string, domain: string | null): boolean => hasSiteImage(key, path.join(TENANTS_BASE, domain || "global"));

export { hasIconSvg, hasUploadedImage, siteIconSvg, siteImagesVersion, siteLogo, siteLook };
