// Appearance settings -> v8 design tokens. No imports on purpose: the client
// build (scripts/check-contrast.mjs) loads the compiled file to check the result
// against src/client/css/tokens.css, and the settings page runs it in the
// browser for its preview, so this must stay free of side effects.

type Rgb = [number, number, number];
type Oklch = { l: number; c: number; h: number };
type ThemeName = "dark" | "light";
type ThemeTokens = { hue: number; accentDark: string; accentLight: string };
type Vars = { [name: string]: string };
type SectionName = "media" | "relay" | "identity" | "pay";

type HomeSection = "connect" | "custom" | "relay" | "files" | "popular" | "notes" | "people";

// The appearance settings the tokens come from, already valid.
type Look = {
	accentColor: string;
	sectionColors: boolean;
	mediaColor: string;
	relayColor: string;
	identityColor: string;
	paymentsColor: string;
	background: "plain" | "tinted" | "gradient";
	fonts: "geist" | "plain" | "condensed" | "serif" | "mono" | "system";
	corners: "square" | "soft" | "round";
	colorMode: "system" | "light" | "dark";
	homeCover: "network" | "image" | "none";
	galleryLayout: "rows" | "grid" | "columns";
	// A line above the files of each hour.
	galleryHours: boolean;
	// What the home page has under its cover, in order.
	homeSections: HomeSection[];
	relayLayout: "list" | "cards";
	relayOrder: "choose" | "new" | "active";
	directoryLayout: "list" | "cards";
	// Who goes first when nobody chose an order.
	directoryOrder: "choose" | "active" | "new";
};

const DEFAULT_HUE = 300;
const DEFAULT_ACCENT: { [key in ThemeName]: Oklch } = {
	dark: { l: 0.6736, c: 0.1977, h: 296.8 },
	light: { l: 0.5, c: 0.21, h: 296.8 },
};

// Lightness and chroma of the neutrals the accent has to read against. Same
// numbers as tokens.css; check-contrast.mjs fails the build if they drift.
const NEUTRALS: { [key in ThemeName]: { [key: string]: [number, number] } } = {
	dark: { bg: [0.165, 0.008], surface: [0.225, 0.01], raised: [0.245, 0.012] },
	light: { bg: [0.99, 0.004], surface: [0.95, 0.008], raised: [1, 0] },
};

// The other backgrounds. A tinted one carries the hue of the accent; the soft
// gradient is the plain one with a glow at the top of the page.
const GROUNDS: { [key in Look["background"]]: { [key in ThemeName]: { [key: string]: [number, number] } } } = {
	plain: NEUTRALS,
	tinted: {
		dark: { bg: [0.185, 0.03], surface: [0.235, 0.034], raised: [0.255, 0.036] },
		light: { bg: [0.98, 0.018], surface: [0.952, 0.03], raised: [0.995, 0.006] },
	},
	gradient: {
		dark: { ...NEUTRALS.dark, glow: [0.24, 0.07] },
		light: { ...NEUTRALS.light, glow: [0.955, 0.045] },
	},
};

const DEFAULT_LOOK: Look = {
	accentColor: "",
	sectionColors: true,
	mediaColor: "",
	relayColor: "",
	identityColor: "",
	paymentsColor: "",
	background: "plain",
	fonts: "geist",
	corners: "square",
	colorMode: "system",
	homeCover: "network",
	galleryLayout: "rows",
	galleryHours: true,
	homeSections: ["connect", "files", "notes", "people"],
	relayLayout: "list",
	relayOrder: "choose",
	directoryLayout: "list",
	directoryOrder: "choose",
};

const LOOK_OPTIONS = {
	background: ["plain", "tinted", "gradient"],
	fonts: ["geist", "plain", "condensed", "serif", "mono", "system"],
	corners: ["square", "soft", "round"],
	colorMode: ["system", "light", "dark"],
	homeCover: ["network", "image", "none"],
	galleryLayout: ["rows", "grid", "columns"],
	directoryLayout: ["list", "cards"],
	relayLayout: ["list", "cards"],
	relayOrder: ["choose", "new", "active"],
	directoryOrder: ["choose", "active", "new"],
} as const;
const LOOK_SWITCHES = ["sectionColors", "galleryHours"] as const;
const HOME_SECTIONS: readonly string[] = ["connect", "custom", "relay", "files", "popular", "notes", "people"];

// The sections as tokens.css has them: the stroke, and the same colour as an
// accent, dark enough in light mode for text and for a button. Lightness, chroma, hue.
type Lch = [number, number, number];
const SECTIONS: { [key in SectionName]: { key: "mediaColor" | "relayColor" | "identityColor" | "paymentsColor"; line: { [key in ThemeName]: Lch }; accent: { [key in ThemeName]: Lch } } } = {
	media: { key: "mediaColor", line: { dark: [0.76, 0.12, 262], light: [0.55, 0.17, 262] }, accent: { dark: [0.76, 0.12, 262], light: [0.51, 0.17, 262] } },
	relay: { key: "relayColor", line: { dark: [0.72, 0.12, 195], light: [0.6, 0.12, 195] }, accent: { dark: [0.72, 0.12, 195], light: [0.48, 0.082, 195] } },
	identity: { key: "identityColor", line: { dark: [0.68, 0.17, 296], light: [0.55, 0.2, 296] }, accent: { dark: [0.68, 0.17, 296], light: [0.51, 0.2, 296] } },
	pay: { key: "paymentsColor", line: { dark: [0.78, 0.15, 75], light: [0.7, 0.16, 70] }, accent: { dark: [0.78, 0.15, 75], light: [0.5, 0.112, 70] } },
};

// The rest of the neutrals, for a sample that can't inherit them from the page.
const INKS: { [key in ThemeName]: Vars } = {
	dark: { "--ink": "oklch(0.95 0.012 var(--hue))", "--ink-muted": "oklch(0.77 0.012 var(--hue))", "--border": "oklch(0.56 0.012 var(--hue))", "--border-subtle": "oklch(0.35 0.05 var(--hue))" },
	light: { "--ink": "oklch(0.22 0.02 var(--hue))", "--ink-muted": "oklch(0.46 0.02 var(--hue))", "--border": "oklch(0.62 0.012 var(--hue))", "--border-subtle": "oklch(0.88 0.008 var(--hue))" },
};

// Fonts the bundle already has, or the ones of the system. No downloads.
const SERIF = "'Iowan Old Style', 'Palatino Linotype', Palatino, 'Book Antiqua', Georgia, serif";
const FONTS: { [key in Look["fonts"]]: Vars } = {
	geist: { "--font-ui": "'Geist Variable', 'Geist Stand-in', system-ui, sans-serif", "--font-display": "'Archivo Variable', 'Archivo Stand-in', var(--font-ui)", "--display-stretch": "112%", "--tracking-display": "-0.03em", "--display-words": "normal" },
	plain: { "--font-display": "var(--font-ui)", "--display-stretch": "100%", "--tracking-display": "-0.035em" },
	condensed: { "--display-stretch": "72%", "--tracking-display": "0", "--display-words": "0.06em" },
	serif: { "--font-display": SERIF, "--display-stretch": "100%", "--tracking-display": "-0.015em" },
	mono: { "--font-display": "var(--font-mono)", "--display-stretch": "100%", "--tracking-display": "-0.055em" },
	system: { "--font-ui": "system-ui, sans-serif", "--font-display": "system-ui, sans-serif", "--display-stretch": "100%", "--tracking-display": "-0.025em" },
};

const CORNERS: { [key in Look["corners"]]: Vars } = {
	square: { "--radius-sm": "2px", "--radius-md": "2px", "--radius-lg": "4px" },
	soft: { "--radius-sm": "6px", "--radius-md": "8px", "--radius-lg": "12px" },
	round: { "--radius-sm": "10px", "--radius-md": "16px", "--radius-lg": "22px" },
};

// --accent-hover in tokens.css is the accent mixed 92% with black in oklch.
const HOVER_MIX = 0.92;
// Below this chroma the tenant colour is a grey and has no usable hue.
const MIN_CHROMA = 0.03;
// Strokes and markers (WCAG 1.4.11).
const MIN_LINE = 3;
const MAX_CHROMA = 0.21;

const toLinear = (v: number): number => v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
const toGamma = (v: number): number => v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v));

/**
 * Parses a CSS hex colour (#rgb or #rrggbb).
 * @param hex - The colour as written in the config.
 * @returns The sRGB channels in 0..1, or null when it isn't a hex colour.
 */
const parseHex = (hex: string): Rgb | null => {
	const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex ?? "").trim());
	if (!m) return null;
	const full = m[1].length == 3 ? m[1].split("").map(ch => ch + ch).join("") : m[1];
	return [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16) / 255) as Rgb;
};

/**
 * Converts an oklch colour to linear sRGB, without clipping.
 * @returns The linear channels; outside 0..1 means out of the sRGB gamut.
 */
const oklchToLinear = (l: number, c: number, h: number): Rgb => {
	const a = c * Math.cos(h * Math.PI / 180);
	const b = c * Math.sin(h * Math.PI / 180);
	const l_ = Math.pow(l + 0.3963377774 * a + 0.2158037573 * b, 3);
	const m_ = Math.pow(l - 0.1055613458 * a - 0.0638541728 * b, 3);
	const s_ = Math.pow(l - 0.0894841775 * a - 1.2914855480 * b, 3);
	return [
		4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
		-1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
		-0.0041960863 * l_ - 0.7034186147 * m_ + 1.7076147010 * s_,
	];
};

/**
 * Converts an oklch colour to sRGB, clipping each channel the way a browser
 * does on an sRGB display.
 * @returns The sRGB channels in 0..1.
 */
const oklchToRgb = (l: number, c: number, h: number): Rgb => {
	return oklchToLinear(l, c, h).map(v => clamp(toGamma(clamp(v, 0, 1)), 0, 1)) as Rgb;
};

/**
 * Converts an sRGB colour to oklch.
 * @param rgb - The sRGB channels in 0..1.
 */
const rgbToOklch = (rgb: Rgb): Oklch => {
	const [r, g, b] = rgb.map(toLinear);
	const l_ = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m_ = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s_ = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	const l = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_;
	const a = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_;
	const bb = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_;
	const h = Math.atan2(bb, a) * 180 / Math.PI;
	return { l, c: Math.sqrt(a * a + bb * bb), h: h < 0 ? h + 360 : h };
};

/**
 * Formats an sRGB colour as #rrggbb.
 */
const rgbToHex = (rgb: Rgb): string => {
	return "#" + rgb.map(v => Math.round(clamp(v, 0, 1) * 255).toString(16).padStart(2, "0")).join("");
};

/**
 * WCAG 2 contrast ratio between two sRGB colours.
 * @returns A ratio from 1 to 21.
 */
const contrastRatio = (a: Rgb, b: Rgb): number => {
	const lum = (rgb: Rgb): number => {
		const [r, g, bl] = rgb.map(toLinear);
		return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
	};
	const la = lum(a), lb = lum(b);
	return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};

// Largest chroma up to `wanted` that still fits in sRGB at this lightness and hue.
const fitChroma = (l: number, wanted: number, h: number): number => {
	const fits = (c: number): boolean => oklchToLinear(l, c, h).every(v => v >= -0.0005 && v <= 1.0005);
	if (fits(wanted)) return wanted;
	let lo = 0, hi = wanted;
	for (let i = 0; i < 20; i++) {
		const mid = (lo + hi) / 2;
		if (fits(mid)) lo = mid; else hi = mid;
	}
	return lo;
};

// Everything tokens.css asks of --accent, for one theme at one hue. Asked
// with a little headroom so rounding to hex can't land a hair under.
const MARGIN = 0.05;
const accentPasses = (theme: ThemeName, hue: number, accent: Rgb, hover: Rgb, background: Look["background"]): boolean => {
	const ground = (name: string): Rgb => groundRgb(theme, hue, background, name);
	const bg = ground("bg");
	return contrastRatio(accent, bg) >= 4.5 + MARGIN				// links in prose, and --bg text on a primary button
		&& contrastRatio(accent, ground("surface")) >= 4.5 + MARGIN	// text on a card
		&& contrastRatio(accent, ground("raised")) >= 3 + MARGIN	// focus ring on a menu
		&& (background != "gradient" || contrastRatio(accent, ground("glow")) >= 4.5 + MARGIN)
		&& contrastRatio(hover, bg) >= 4.5 + MARGIN;				// --bg text on a hovered primary button
};

const groundRgb = (theme: ThemeName, hue: number, background: Look["background"], name: string): Rgb => {
	const [l, c] = GROUNDS[background][theme][name];
	// The plain ones are what tokens.css writes; the rest go out as fitted hex.
	return oklchToRgb(l, background == "plain" ? c : fitChroma(l, c, hue), hue);
};

const deriveAccent = (theme: ThemeName, hue: number, base: Oklch, background: Look["background"] = "plain"): string => {
	const dark = theme == "dark";
	const step = dark ? 0.005 : -0.005;
	let l = dark ? clamp(base.l, 0.62, 0.82) : clamp(base.l, 0.35, 0.55);
	// Black or white: ink on paper, and the other way round.
	if (base.c == 0 && (base.l < 0.2 || base.l > 0.97)) l = dark ? 0.94 : 0.22;
	for (let i = 0; i < 80 && l > 0.15 && l < 0.97; i++, l += step) {
		const c = fitChroma(l, Math.min(base.c, MAX_CHROMA), base.h);
		// Judge the colour the browser will get: the rounded hex, and the
		// hover it mixes from that hex.
		const hex = rgbToHex(oklchToRgb(l, c, base.h));
		const accent = parseHex(hex) as Rgb;
		const mixed = rgbToOklch(accent);
		const hover = oklchToRgb(mixed.l * HOVER_MIX, mixed.c * HOVER_MIX, mixed.h);
		if (accentPasses(theme, hue, accent, hover, background)) return hex;
	}
	const fallback = DEFAULT_ACCENT[theme];
	return rgbToHex(oklchToRgb(fallback.l, fallback.c, fallback.h));
};

// The stroke of a section: the colour as chosen, moved only until it shows.
const deriveLine = (theme: ThemeName, hue: number, base: Oklch, background: Look["background"]): string => {
	const dark = theme == "dark";
	let l = dark ? clamp(base.l, 0.6, 0.85) : clamp(base.l, 0.4, 0.7);
	for (let i = 0; i < 60; i++, l += dark ? 0.005 : -0.005) {
		const hex = rgbToHex(oklchToRgb(l, fitChroma(l, Math.min(base.c, MAX_CHROMA), base.h), base.h));
		if (["bg", "surface"].every(name => contrastRatio(parseHex(hex) as Rgb, groundRgb(theme, hue, background, name)) >= MIN_LINE)) return hex;
	}
	return deriveAccent(theme, hue, base, background);
};

/**
 * Derives the two tenant knobs of the v8 tokens from the tenant's main colour:
 * the hue that tints the neutrals and an accent per theme. The accent keeps
 * the tenant's hue and chroma, and its lightness is moved until it passes the
 * same contrast pairs the build checks, so no tenant colour can end up
 * unreadable in either theme.
 * @param color1 - appearance.accentColor, a hex colour.
 * @param background - appearance.background: what the accent has to read against.
 * @returns The hue and one accent per theme as #rrggbb.
 */
const deriveThemeTokens = (color1: string, background: Look["background"] = "plain"): ThemeTokens => {
	const rgb = parseHex(color1);
	// Our purple written out: a domain can pick it when the global one is another.
	if (rgb == null || rgbToHex(rgb) == DEFAULT_ACCENT_HEX) {
		return {
			hue: DEFAULT_HUE,
			accentDark: background == "plain" ? DEFAULT_ACCENT_HEX : deriveAccent("dark", DEFAULT_HUE, DEFAULT_ACCENT.dark, background),
			accentLight: background == "plain" ? rgbToHex(oklchToRgb(DEFAULT_ACCENT.light.l, DEFAULT_ACCENT.light.c, DEFAULT_ACCENT.light.h)) : deriveAccent("light", DEFAULT_HUE, DEFAULT_ACCENT.light, background),
		};
	}
	const source = sourceOf(rgb);
	const hue = source.h;
	return {
		hue,
		accentDark: deriveAccent("dark", hue, source, background),
		accentLight: deriveAccent("light", hue, source, background),
	};
};

// A grey has no hue of its own: it keeps the default tint.
const sourceOf = (rgb: Rgb): Oklch => {
	const base = rgbToOklch(rgb);
	return base.c < MIN_CHROMA ? { l: base.l, c: 0, h: DEFAULT_HUE } : { l: base.l, c: base.c, h: Math.round(base.h * 10) / 10 };
};
const DEFAULT_ACCENT_HEX = rgbToHex(oklchToRgb(DEFAULT_ACCENT.dark.l, DEFAULT_ACCENT.dark.c, DEFAULT_ACCENT.dark.h));

/**
 * Turns whatever the config holds into a valid look: what is missing or wrong
 * takes today's value, so nothing typed by hand reaches the CSS.
 * @param raw - The appearance section of the config.
 */
const readLook = (raw: { [key: string]: unknown } | null | undefined): Look => {
	const from = raw ?? {};
	const look = { ...DEFAULT_LOOK } as { [key: string]: unknown };
	for (const key of ["accentColor", "mediaColor", "relayColor", "identityColor", "paymentsColor"]) {
		const rgb = parseHex(String(from[key] ?? ""));
		if (rgb) look[key] = rgbToHex(rgb);
	}
	for (const [key, options] of Object.entries(LOOK_OPTIONS)) {
		if ((options as readonly unknown[]).includes(from[key])) look[key] = from[key];
	}
	for (const key of LOOK_SWITCHES) if (typeof from[key] == "boolean") look[key] = from[key];
	if (Array.isArray(from.homeSections)) look.homeSections = [...new Set(from.homeSections)].filter(name => HOME_SECTIONS.includes(name));
	return look as Look;
};

const isGrey = (look: Look): boolean => {
	const rgb = parseHex(look.accentColor);
	return rgb != null && sourceOf(rgb).c == 0;
};
const groundHex = (look: Look, theme: ThemeName, hue: number, name: string): string =>
	rgbToHex(isGrey(look) ? oklchToRgb(GROUNDS[look.background][theme][name][0], 0, 0) : groundRgb(theme, hue, look.background, name));

/**
 * What a look changes of tokens.css, one set per theme. `shared` is the same in both.
 * @param look - The appearance settings, through readLook.
 * @param full - Every token it touches, changed or not: for a sample inside a page that has another look.
 */
const lookVars = (look: Look, full = false): { shared: Vars, dark: Vars, light: Vars } => {
	const { background } = look;
	const t = deriveThemeTokens(look.accentColor, background);
	const shared: Vars = {
		"--hue": String(t.hue),
		...(full ? { ...FONTS.geist, ...CORNERS.square } : {}),
		...(look.fonts != "geist" ? FONTS[look.fonts] : {}),
		...(look.corners != "square" ? CORNERS[look.corners] : {}),
	};
	const themes: { [key in ThemeName]: Vars } = { dark: { "--accent": t.accentDark }, light: { "--accent": t.accentLight } };
	if (background == "gradient") {
		shared["--ground"] = "radial-gradient(72rem 34rem at 78% -8rem, var(--glow), transparent), radial-gradient(48rem 26rem at 8% -10rem, color-mix(in oklch, var(--glow) 60%, transparent), transparent)";
		// The bar has no fill of its own until something scrolls under it.
		shared["--nav-ground"] = "transparent";
	}
	for (const theme of ["dark", "light"] as ThemeName[]) {
		const vars = themes[theme];
		const ground = (name: string): string => groundHex(look, theme, t.hue, name);
		// A grey accent tints nothing: black and white stay black and white.
		const grey = isGrey(look);
		if (full) Object.assign(vars, INKS[theme], { "--accent-hover": "color-mix(in oklch, var(--accent) 92%, black)" });
		if (background == "tinted" || grey || full) {
			vars["--bg"] = ground("bg");
			vars["--surface"] = ground("surface");
			vars["--surface-raised"] = ground("raised");
		}
		if (grey) vars["--border-subtle"] = theme == "dark" ? "oklch(0.35 0 0)" : "oklch(0.88 0 0)";
		if (background == "gradient") vars["--glow"] = ground("glow");
		for (const [name, section] of Object.entries(SECTIONS)) {
			const color = parseHex(look[section.key]);
			if (!look.sectionColors) {
				vars[`--line-${name}`] = "var(--accent)";
				vars[`--accent-${name}`] = "var(--accent)";
			} else if (color && rgbToHex(color) != sectionHex(name as SectionName)) {
				vars[`--line-${name}`] = deriveLine(theme, t.hue, sourceOf(color), background);
				vars[`--accent-${name}`] = deriveAccent(theme, t.hue, sourceOf(color), background);
			} else if (full) {
				vars[`--line-${name}`] = `oklch(${section.line[theme].join(" ")})`;
				vars[`--accent-${name}`] = `oklch(${section.accent[theme].join(" ")})`;
			}
		}
	}
	return { shared, ...themes };
};

/**
 * The colour of a section as it comes, to show in a colour field that is empty.
 */
const sectionHex = (name: SectionName): string => rgbToHex(oklchToRgb(...SECTIONS[name].line.dark));

const declarations = (vars: Vars): string => Object.entries(vars).map(([name, value]) => `${name}: ${value};`).join(" ");

/**
 * What /static/css/theme.css serves.
 * @param look - The appearance settings, through readLook.
 * @returns CSS overriding the tokens for both themes. With the settings as they come, only --hue and --accent.
 */
const lookCss = (look: Look): string => {
	const { shared, dark, light } = lookVars(look);
	return `:root { ${declarations({ ...shared, ...dark })} }\n`
		+ `html[data-theme="light"] { ${declarations(light)} }\n`;
};

/**
 * The page background of each theme as #rrggbb, for what lives outside the CSS:
 * the browser's bar and the installed app.
 */
const lookGrounds = (look: Look): { dark: string, light: string } => {
	const { hue } = deriveThemeTokens(look.accentColor, look.background);
	return { dark: groundHex(look, "dark", hue, "bg"), light: groundHex(look, "light", hue, "bg") };
};

export {
	deriveThemeTokens,
	readLook,
	lookVars,
	lookCss,
	lookGrounds,
	sectionHex,
	parseHex,
	oklchToRgb,
	rgbToOklch,
	rgbToHex,
	contrastRatio,
	NEUTRALS,
	DEFAULT_HUE,
	DEFAULT_ACCENT,
	DEFAULT_ACCENT_HEX,
	DEFAULT_LOOK,
	LOOK_OPTIONS,
	SECTIONS,
	INKS,
	FONTS,
	CORNERS,
	HOVER_MIX,
};
export type { Rgb, Oklch, ThemeName, ThemeTokens, Look, SectionName, Vars };
