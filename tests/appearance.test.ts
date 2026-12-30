import { describe, expect, test } from "vitest";
import { appearanceFields, appearancePresets, presetLook, presetOf } from "../src/lib/frontend/appearance-fields.js";
import { contrastRatio, lookCss, lookGrounds, lookVars, parseHex, readLook, type Rgb } from "../src/lib/frontend/theme.js";
import { defaultConfig } from "../src/interfaces/config.js";
import { settingProblem } from "../src/lib/config/validate.js";
import { findSetting } from "../src/lib/frontend/settings/index.js";
import type { Setting } from "../src/lib/frontend/settings/types.js";
import { svgProblem } from "../src/lib/frontend/svg.js";

const hex = (value: string): Rgb => parseHex(value) as Rgb;
const themes = ["dark", "light"] as const;
const problem = (key: string, value: unknown): string => settingProblem(findSetting(key, defaultConfig) as Setting, value);
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("look", () => {

	test("the settings as they come give the look the site always had", () => {
		const css = ":root { --hue: 300; --accent: #a575ff; }\nhtml[data-theme=\"light\"] { --accent: #7438c9; }\n";
		expect(lookCss(readLook(defaultConfig.appearance))).toBe(css);
		expect(lookCss(readLook(undefined))).toBe(css);
		expect(lookCss(presetLook(appearancePresets[0]))).toBe(css);
		expect(lookGrounds(readLook({}))).toEqual({ dark: "#0f0e11", light: "#fcfbfe" });
	});

	test("nothing written by hand reaches the css", () => {
		const evil = "red; } body { display: none";
		const look = readLook({ accentColor: evil, mediaColor: evil, background: evil, fonts: "constructor", corners: "__proto__", colorMode: evil, homeCover: 3, galleryLayout: evil, galleryHours: evil });
		expect(look).toEqual(readLook({}));
	});

	// Buttons, links and focus of every page, for the presets and any color.
	const colors = Array.from({ length: 60 }, () => "#" + Math.floor(Math.random() * 0x1000000).toString(16).padStart(6, "0"));
	test("presets and random colors stay readable", () => {
		const looks = [
			...appearancePresets.map(presetLook),
			...colors.map((color, i) => readLook({
				accentColor: color, mediaColor: colors[(i + 7) % 60], relayColor: colors[(i + 13) % 60], identityColor: color, paymentsColor: colors[(i + 29) % 60],
				background: ["plain", "tinted", "gradient"][i % 3], sectionColors: i % 4 != 0,
			})),
		];
		for (const look of looks) {
			const vars = lookVars(look, true);
			for (const theme of themes) {
				const own = vars[theme];
				for (const name of ["--accent", "--accent-media", "--accent-relay", "--accent-identity", "--accent-pay"]) {
					const color = own[name].startsWith("var") ? own["--accent"] : own[name];
					if (!color.startsWith("#")) continue; // the ones of tokens.css, checked by the build
					expect(contrastRatio(hex(color), hex(own["--bg"])), `${name} ${color} ${theme}`).toBeGreaterThanOrEqual(4.5);
					expect(contrastRatio(hex(color), hex(own["--surface"])), `${name} ${color} ${theme} card`).toBeGreaterThanOrEqual(4.5);
				}
			}
		}
	});

	test("one accent for the whole site when section colors are off", () => {
		const { dark, light } = lookVars(readLook({ accentColor: "#1c9bd8", sectionColors: false, mediaColor: "#ff0000" }));
		for (const vars of [dark, light]) expect([vars["--accent-media"], vars["--line-relay"]]).toEqual(["var(--accent)", "var(--accent)"]);
	});
});

describe("fields", () => {

	test("every setting is in the config with the default its field says", () => {
		for (const field of appearanceFields.filter(f => f.type != "file")) {
			const key = field.key.replace("appearance.", "");
			expect((defaultConfig.appearance as Record<string, unknown>)[key], field.key).toEqual(field.default);
			expect(problem(field.key, field.default), field.key).toBe("");
		}
	});

	test("a preset fills valid values and is recognised until something changes", () => {
		for (const preset of appearancePresets) {
			for (const [key, value] of Object.entries(preset.fills)) expect(problem(`appearance.${key}`, value), `${preset.name} ${key}`).toBe("");
			expect(presetOf(preset.fills)).toBe(preset.name);
			expect(presetOf({ ...preset.fills, homeCover: "none", galleryLayout: "grid", galleryHours: false })).toBe(preset.name);
			expect(presetOf({ ...preset.fills, corners: preset.fills.corners == "soft" ? "round" : "soft" })).toBe("");
		}
		expect(presetOf(defaultConfig.appearance)).toBe("nostrcheck");
	});

	test("wrong values are refused", () => {
		expect(problem("appearance.accentColor", "purple")).not.toBe("");
		expect(problem("appearance.mediaColor", "#12")).not.toBe("");
		expect(problem("appearance.corners", "pointy")).not.toBe("");
		expect(problem("appearance.sectionColors", "false")).not.toBe("");
		expect(problem("appearance.relayColor", "")).toBe("");
	});
});

describe("svg", () => {
	const svg = (inside: string, attributes = ""): string => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"${attributes}>${inside}</svg>`;

	test("drawings are taken", () => {
		for (const good of [
			svg("<path d='M0 0h10v10z' fill=\"#a575ff\"/>"),
			`\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n<!-- made by hand -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n${svg("<g/>")}`,
			svg("<defs><linearGradient id='a'><stop offset='0'/></linearGradient></defs><rect fill='url(#a)' width='4' height='4'/><use href='#a'/>"),
			svg("<style>.a { fill: #fff; } .b { fill: url(#a); }</style><style><![CDATA[ .c > .d { fill: red } ]]></style>"),
			svg("<sodipodi:namedview id='x'><inkscape:grid/></sodipodi:namedview><metadata><rdf:RDF><cc:Work rdf:about=''/></rdf:RDF></metadata>", " xmlns:sodipodi='http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd' xmlns:inkscape='http://www.inkscape.org/namespaces/inkscape' xmlns:rdf='http://www.w3.org/1999/02/22-rdf-syntax-ns#' xmlns:cc='http://creativecommons.org/ns#'"),
			svg("<image href='data:image/png;base64,iVBORw0KGgo='/>"),
		]) expect(svgProblem(bytes(good)), good).toBe("");
	});

	test("anything that runs or loads is refused", () => {
		for (const bad of [
			svg("<script>alert(1)</script>"),
			svg("<SCRIPT href='#a'/>"),
			svg("<g onclick='alert(1)'/>"),
			svg("", " onload='alert(1)'"),
			svg("", "\nonload = 'alert(1)'"),
			svg("<foreignObject><p>x</p></foreignObject>"),
			svg("<a href='https://x.test'><path/></a>"),
			svg("<use href='https://x.test/a.svg#a'/>"),
			svg("<use xlink:href='//x.test/a.svg#a'/>", " xmlns:xlink='http://www.w3.org/1999/xlink'"),
			svg("<image href='https://x.test/pixel.png'/>"),
			svg("<image href='data:image/svg+xml;base64,PHN2Zz4='/>"),
			svg("<set attributeName='href' to='javascript:alert(1)'/>"),
			svg("<animate attributeName='href' values='java&#115;cript:alert(1)'/>"),
			svg("<use href='java&#x73;cript:alert(1)'/>"),
			svg("<style>@import 'https://x.test/a.css';</style>"),
			svg("<style>.a{fill:url(https://x.test/a)}</style>"),
			svg("<style>.a{fill:u\\72l(https://x.test/a)}</style>"),
			svg("<style>.a{fill:ur<!-- -->l(https://x.test/a)}</style>"),
			svg("<style>@im/**/port 'x'; .a{fill:u/**/rl(//x.test)}</style>"),
			svg("<rect style='fill:url(//x.test/a)'/>"),
			svg("<rect fill='url( \"https://x.test/a\" )'/>"),
			svg("<x:script>alert(1)</x:script>", " xmlns:x='http://www.w3.org/2000/svg'"),
			svg("<x:script>alert(1)</x:script>", " xmlns:x='http://www.w3.org/1999/xhtml'"),
			svg("<g xmlns='http://www.w3.org/1999/xhtml'/>"),
			svg("<svg:script/>", " xmlns:svg='http://www.w3.org/2000/svg'"),
			`<!DOCTYPE svg [<!ENTITY x "<script>alert(1)</script>">]>${svg("&x;")}`,
			`<?xml-stylesheet href="https://x.test/a.css"?>${svg("")}`,
			`<?xml version="1.0" encoding="UTF-7"?>${svg("")}`,
			svg("<g>"),
			svg("") + svg(""),
			"<html><svg></svg></html>",
			"not an svg",
			"",
		]) expect(svgProblem(bytes(bad)), bad).not.toBe("");
		expect(svgProblem(new Uint8Array([0xff, 0xfe, 0x3c, 0x00]))).not.toBe("");
		expect(svgProblem(bytes(svg("<g/>".repeat(200000))))).toMatch(/too large/);
	});
});
