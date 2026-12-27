import fs from "fs";
import path from "path";
import sharp from "sharp";
import { settingsFileConfig, siteIconFiles } from "../../interfaces/appearance.js";
import { svgProblem } from "./svg.js";

const RASTER = ["png", "jpeg", "webp"];

const fileNames = (key: string): string[] => {
	if (key == "appearance.site.icon") return siteIconFiles;
	const name = key.replace(/\./g, "-");
	return ["png", "webp", "svg"].map(extension => `${name}.${extension}`);
};

// A favicon.ico is a list of PNG files with a header.
const toIco = (images: { size: number, png: Buffer }[]): Buffer => {
	const header = Buffer.alloc(6 + images.length * 16);
	header.writeUInt16LE(1, 2);
	header.writeUInt16LE(images.length, 4);
	let offset = header.length;
	images.forEach(({ size, png }, i) => {
		const at = 6 + i * 16;
		header.writeUInt8(size, at);
		header.writeUInt8(size, at + 1);
		header.writeUInt16LE(1, at + 4);
		header.writeUInt16LE(32, at + 6);
		header.writeUInt32LE(png.length, at + 8);
		header.writeUInt32LE(offset, at + 12);
		offset += png.length;
	});
	return Buffer.concat([header, ...images.map(image => image.png)]);
};

/**
 * Whether a site uploaded its own image for a setting.
 * @param key - Setting the image belongs to.
 * @param folder - Folder of the site inside resources/tenants.
 * @returns True when there is one.
 */
const hasSiteImage = (key: string, folder: string): boolean => fileNames(key).some(name => fs.existsSync(path.join(folder, name)));

/**
 * Takes away the image a site uploaded for a setting: it goes back to the one before.
 * @param key - Setting the image belongs to.
 * @param folder - Folder of the site inside resources/tenants.
 * @returns Whether there was any.
 */
const removeSiteImage = async (key: string, folder: string): Promise<boolean> => {
	let removed = false;
	for (const name of fileNames(key)) {
		try { await fs.promises.rm(path.join(folder, name)); removed = true; } catch { /* it wasn't there */ }
	}
	return removed;
};

/**
 * Keeps an image of the site: a logo, its icon in all sizes, the home cover or the icon of the relay.
 * @param key - Setting the image belongs to.
 * @param folder - Folder of the site inside resources/tenants.
 * @param file - The bytes as uploaded.
 * @param maxPixels - Limit for the picture once open.
 * @returns Why it can't be kept, "" when it is done.
 */
const saveSiteImage = async (key: string, folder: string, file: Buffer, maxPixels: number): Promise<string> => {
	const options = settingsFileConfig[key] || settingsFileConfig["default"];
	const baseName = key.replace(/\./g, "-");

	// What the file is, not what its name says.
	let format = "", longest = 0;
	try {
		const metadata = await sharp(file, { limitInputPixels: maxPixels }).metadata();
		format = metadata.format || "";
		longest = Math.max(metadata.width || 0, metadata.height || 0);
	} catch { /* not a picture */ }
	const svg = format == "svg" || (format == "" && file.subarray(0, 1024).toString("latin1").includes("<svg"));
	if (svg && options.svg) {
		const problem = svgProblem(file) || (format == "" ? "This SVG can't be drawn" : "");
		if (problem != "") return problem;
	} else if (!RASTER.includes(format)) return options.svg ? "Use an SVG, PNG, JPG or WebP" : "Use a PNG, JPG or WebP";

	// A small SVG is drawn at the size it is needed, not enlarged after.
	const density = Math.min(2400, Math.max(72, 72 * options.width / (longest || options.width)));
	const picture = () => sharp(file, { limitInputPixels: maxPixels, ...(svg ? { density } : {}) }).rotate();
	const clear = { r: 0, g: 0, b: 0, alpha: 0 };
	const written: { name: string, body: Buffer }[] = [];
	if (key == "appearance.site.icon") {
		// `inner` leaves an edge around it, on white.
		const square = (size: number, inner = size): Promise<Buffer> => {
			const icon = picture().resize(inner, inner, { fit: "contain", background: clear });
			const edge = (size - inner) / 2;
			// Both white: sharp flattens before it extends, and a clear edge would stay clear.
			return (edge > 0 ? icon.flatten({ background: "#ffffff" }).extend({ top: edge, bottom: edge, left: edge, right: edge, background: "#ffffff" }) : icon).png().toBuffer();
		};
		const small = await Promise.all([16, 32, 48].map(async size => ({ size, png: await square(size) })));
		written.push(
			// As it came: it can carry colors for light and dark tabs.
			...(svg ? [{ name: "favicon.svg", body: file }] : []),
			{ name: "favicon.ico", body: toIco(small) },
			{ name: "favicon-16x16.png", body: small[0].png },
			{ name: "favicon-32x32.png", body: small[1].png },
			// iOS paints what is clear in black, and Android cuts the maskable one to a circle.
			{ name: "apple-touch-icon.png", body: await square(180, 156) },
			{ name: "maskable-512x512.png", body: await square(512, 368) },
			{ name: "android-chrome-192x192.png", body: await square(192) },
			{ name: "android-chrome-512x512.png", body: await square(512) },
		);
	} else if (svg) {
		written.push({ name: `${baseName}.svg`, body: file });
	} else {
		// A transparency nobody uses would hide that the logo has a background.
		const solid = (await sharp(file, { limitInputPixels: maxPixels }).stats()).isOpaque && !options.pad;
		const resized = (solid ? picture().removeAlpha() : picture()).resize(options.width, options.height, options.pad ? { fit: "contain", background: clear } : { fit: "inside", withoutEnlargement: true });
		written.push({
			name: `${baseName}.${options.format}`,
			body: await (options.format == "webp" ? resized.webp({ quality: options.quality }) : resized.png()).toBuffer(),
		});
	}

	await fs.promises.mkdir(folder, { recursive: true });
	for (const { name, body } of written) {
		// Renamed into place: nobody gets half a file, and the folder shows it changed.
		const temporary = path.join(folder, `.${name}.${process.pid}`);
		await fs.promises.writeFile(temporary, body);
		await fs.promises.rename(temporary, path.join(folder, name));
	}
	// The same logo in another format would still win over the new one.
	for (const name of fileNames(key)) if (!written.some(w => w.name == name)) await fs.promises.rm(path.join(folder, name), { force: true });
	return "";
};

export { hasSiteImage, removeSiteImage, saveSiteImage };
