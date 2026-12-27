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

/**
 * Whether the image of a setting was uploaded, and isn't the one the server comes with.
 * @param key - Setting the image belongs to.
 * @param domain - The domain, null for the global settings.
 * @returns True when there is one in its folder.
 */
const hasUploadedImage = (key: string, domain: string | null): boolean => hasSiteImage(key, path.join(TENANTS_BASE, domain || "global"));

export { hasUploadedImage, siteImagesVersion, siteLook };
