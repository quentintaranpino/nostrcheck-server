// Whether an SVG is only a drawing. It is not cleaned: one that carries anything
// that can run, animate a link or ask for another file is refused, with what to
// take out. No imports, so it can be tested on its own.

const MAX_BYTES = 512 * 1024;

const DRAWING = new Set([
	"svg", "g", "defs", "symbol", "use", "title", "desc", "metadata", "switch", "style",
	"path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan", "textpath", "image",
	"lineargradient", "radialgradient", "stop", "pattern", "clippath", "mask", "marker", "view",
	"filter", "feblend", "fecolormatrix", "fecomponenttransfer", "fecomposite", "feconvolvematrix", "fediffuselighting",
	"fedisplacementmap", "fedistantlight", "fedropshadow", "feflood", "fefunca", "fefuncb", "fefuncg", "fefuncr",
	"fegaussianblur", "femerge", "femergenode", "femorphology", "feoffset", "fepointlight", "fespecularlighting",
	"fespotlight", "fetile", "feturbulence",
]);
// Notes of the drawing programs (Inkscape, Illustrator, Sketch). Browsers ignore
// them as long as their names don't stand for SVG or HTML, see attributeProblem.
const NOTES = /^(sodipodi|inkscape|rdf|cc|dc|sketch|serif|i|x|a|bx)$/;
const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

const INVALID = "This is not a valid SVG";
const refuse = (what: string): string => `This SVG has ${what}. Export it again as a plain SVG, or use a PNG`;

// url() can only point inside the drawing.
const cssProblem = (css: string): string => {
	if (css.includes("\\") || css.includes("&")) return "coded characters in its styles";
	const plain = css.replace(/\/\*[\s\S]*?\*\//g, "");
	if (/@import|@font-face|@namespace|expression\s*\(|script\s*:|-moz-binding|behavior\s*:|image-set|image\s*\(|src\s*\(/i.test(plain)) return "styles that load or run things";
	for (const m of plain.matchAll(/url\s*\(\s*['"]?\s*([^'")]*)/gi)) if (!m[1].startsWith("#")) return "styles that load another file";
	return "";
};

const linkOk = (value: string): boolean => /^#\S*$/.test(value) || /^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(value);

const attributeProblem = (name: string, value: string): string => {
	const lower = name.toLowerCase();
	const local = lower.split(":").pop() || "";
	if (local.startsWith("on")) return `an event handler (${name})`;
	// Letters written as numbers are a way to hide a word.
	if (/&(?!(amp|lt|gt|quot|apos);)/i.test(value)) return "coded characters in its attributes";
	if (/script:/i.test(value.replace(/\s/g, ""))) return "a script link";
	if (local == "href" || local == "src") return linkOk(value.trim()) ? "" : "a link to another file or page";
	if (lower == "xml:base") return "a link to another file or page";
	if (lower == "xmlns" && value != SVG_NS) return "content that isn't SVG";
	if (lower.startsWith("xmlns:")) {
		if (local == "svg" ? value != SVG_NS : value == SVG_NS || /xhtml|xml-events|MathML/i.test(value) || (local == "xlink" && value != XLINK_NS)) return "content that isn't SVG";
	}
	return local == "style" || /url\s*\(/i.test(value) ? cssProblem(value) : "";
};

/**
 * Checks an SVG before keeping it as a logo or an icon.
 * @param file - The bytes as uploaded.
 * @returns What it carries that a drawing doesn't need, "" when it is fine.
 */
const svgProblem = (file: Uint8Array): string => {
	if (file.byteLength > MAX_BYTES) return "The SVG is too large, the most is 512 KB";
	let text: string;
	try { text = new TextDecoder("utf-8", { fatal: true }).decode(file).trimStart(); } catch { return "The SVG has to be saved as UTF-8"; }

	const declaration = /^<\?xml\s[^?<>]*\?>/.exec(text);
	if (declaration) {
		const encoding = /encoding\s*=\s*["']([^"']*)["']/i.exec(declaration[0]);
		if (encoding && !/^utf-?8$/i.test(encoding[1])) return "The SVG has to be saved as UTF-8";
		text = text.slice(declaration[0].length);
	}

	const open: string[] = [];
	let at = 0, seenRoot = false;
	while (at < text.length) {
		const inside = open[open.length - 1] || "";
		const inStyle = inside == "style" || inside == "svg:style";
		const start = text.indexOf("<", at);
		const words = text.slice(at, start == -1 ? text.length : start);
		if (inStyle) {
			const problem = cssProblem(words);
			if (problem) return refuse(problem);
		} else if (inside == "" && words.trim() != "") return INVALID;
		if (start == -1) break;

		if (text.startsWith("<!--", start)) {
			// A comment cuts a style in two and each half would look fine.
			if (inStyle) return refuse("comments in its styles");
			const end = text.indexOf("-->", start + 4);
			if (end == -1) return INVALID;
			at = end + 3;
			continue;
		}
		if (inStyle && text.startsWith("<![CDATA[", start)) {
			const end = text.indexOf("]]>", start);
			if (end == -1) return INVALID;
			const problem = cssProblem(text.slice(start + 9, end));
			if (problem) return refuse(problem);
			at = end + 3;
			continue;
		}
		// The doctype old programs write. One with entities inside can hide anything.
		const doctype = !seenRoot && /^<!DOCTYPE\s+svg\s+PUBLIC\s+"[^"<>[]*"\s+"[^"<>[]*"\s*>/i.exec(text.slice(start, start + 400));
		if (doctype) {
			at = start + doctype[0].length;
			continue;
		}
		if (text[start + 1] == "!" || text[start + 1] == "?") return refuse("declarations it doesn't need");

		const end = text.indexOf(">", start);
		const tag = /^<(\/?)([a-z][\w.-]*(?::[a-z][\w.-]*)?)((?:\s+[a-z_][\w.:-]*\s*=\s*(?:"[^"<>]*"|'[^'<>]*'))*)\s*(\/?)>$/i.exec(text.slice(start, end + 1));
		if (end == -1 || !tag) return INVALID;
		const [, closing, name, attributes, empty] = tag;
		const lower = name.toLowerCase();
		at = end + 1;
		if (closing) {
			if (open.pop() != lower) return INVALID;
			continue;
		}
		const colon = lower.indexOf(":");
		const prefix = colon == -1 ? "svg" : lower.slice(0, colon);
		const local = lower.slice(colon + 1);
		if (prefix == "svg" ? !DRAWING.has(local) : !NOTES.test(prefix)) return refuse(`a <${name}> inside`);
		if (inside == "" && (seenRoot || prefix != "svg" || local != "svg")) return INVALID;
		seenRoot = true;
		for (const m of attributes.matchAll(/([a-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
			const problem = attributeProblem(m[1], m[2] ?? m[3] ?? "");
			if (problem) return refuse(problem);
		}
		if (!empty) open.push(lower);
	}
	return seenRoot && open.length == 0 ? "" : INVALID;
};

export { svgProblem };
