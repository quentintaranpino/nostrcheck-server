// What can be set about how the site looks: the fields of the settings page and
// the themes to start from. Plain data, read by the server (validation) and by
// the browser (settings page, preview), so no imports with side effects.
import { DEFAULT_ACCENT_HEX, DEFAULT_LOOK, LOOK_OPTIONS, parseHex, readLook, sectionHex, type Look } from "./theme.js";

interface AppearanceOption {
	value: string;
	label: string;
	help?: string;
}

interface AppearanceField {
	// Dotted path in the config; for a file, the name its upload goes with.
	key: string;
	type: "switch" | "color" | "choice" | "text" | "file";
	label: string;
	help: string;
	group: "Theme" | "Colors" | "Style" | "Images";
	options?: AppearanceOption[];
	default: string | boolean;
	// The color in use while the field is empty.
	placeholder?: string;
	// The field only means something while another one has this value.
	when?: { key: string; is: string | boolean };
	// Files: what the picker accepts and where the current one is served.
	accept?: string;
	preview?: string;
	// Show the sample on a dark ground.
	previewDark?: boolean;
}

interface AppearancePreset {
	name: string;
	label: string;
	help: string;
	// What it fills, by config key without "appearance.". The home cover stays as it is.
	fills: Omit<Look, "homeCover"> & { theme: string };
}

const SECTIONS_ON = { key: "appearance.sectionColors", is: true };

/** The section colours as they come, written out: a preset has to undo the ones before it. */
const ownSections = { mediaColor: sectionHex("media"), relayColor: sectionHex("relay"), identityColor: sectionHex("identity"), paymentsColor: sectionHex("pay") };
const preset = (name: string, label: string, help: string, changes: Partial<AppearancePreset["fills"]>): AppearancePreset => {
	const look: Partial<Look> = { ...DEFAULT_LOOK };
	delete look.homeCover;
	return { name, label, help, fills: { ...(look as Omit<Look, "homeCover">), accentColor: DEFAULT_ACCENT_HEX, ...ownSections, ...changes, theme: name } };
};

const appearancePresets: AppearancePreset[] = [
	preset("nostrcheck", "Nostrcheck", "Purple on near black or white, wide headings, square corners.", {}),
	preset("paper", "Paper", "Cream paper, serif headings, brown ink. Opens in light.", {
		accentColor: "#94591b", sectionColors: false, background: "tinted", fonts: "serif", corners: "square", colorMode: "light",
	}),
	preset("terminal", "Terminal", "Green on dark, headings in a code font. Opens in dark.", {
		accentColor: "#3fbf6b", sectionColors: false, background: "tinted", fonts: "mono", corners: "square", colorMode: "dark",
	}),
	preset("ocean", "Ocean", "Clear blue with a soft glow and rounded corners.", {
		accentColor: "#1c9bd8", background: "gradient", fonts: "plain", corners: "soft", mediaColor: "#5b8def", relayColor: "#17b3a3", identityColor: "#1c9bd8", paymentsColor: "#e9a23b",
	}),
	preset("coral", "Coral", "Warm and friendly: coral, a soft glow, very round.", {
		accentColor: "#ff6b57", background: "gradient", fonts: "plain", corners: "round", mediaColor: "#ff8a3d", relayColor: "#2fb39a", identityColor: "#ff6b57", paymentsColor: "#f0b429",
	}),
	preset("ink", "Ink", "Black and white, narrow headings, one accent.", {
		accentColor: "#111111", sectionColors: false, background: "plain", fonts: "condensed", corners: "square",
	}),
];

const appearanceFields: AppearanceField[] = [
	{
		key: "appearance.theme", type: "choice", group: "Theme", label: "Theme",
		help: "A starting point. It fills the settings below, and you can change any of them after.",
		options: appearancePresets.map(({ name, label, help }) => ({ value: name, label, help })), default: "nostrcheck",
	},
	{ key: "appearance.siteName", type: "text", group: "Theme", label: "Site name", help: "Shown in page titles and across the site. Empty uses the address of the server.", default: "" },
	{
		key: "appearance.colorMode", type: "choice", group: "Theme", label: "Light or dark",
		help: "What a visitor sees first. The button in the top bar still changes it for them.",
		options: [{ value: "system", label: "Same as their device" }, { value: "light", label: "Light" }, { value: "dark", label: "Dark" }], default: DEFAULT_LOOK.colorMode,
	},
	{ key: "appearance.accentColor", type: "color", group: "Colors", label: "Accent color", help: "Links, buttons and the current tab. Adjusted in light and dark so it stays readable.", default: "", placeholder: DEFAULT_ACCENT_HEX },
	{ key: "appearance.sectionColors", type: "switch", group: "Colors", label: "A color for each section", help: "Gallery, relay and directory use their own color. Off, the whole site uses the accent.", default: true },
	{ key: "appearance.mediaColor", type: "color", group: "Colors", label: "Gallery and upload", help: "", default: "", placeholder: sectionHex("media"), when: SECTIONS_ON },
	{ key: "appearance.relayColor", type: "color", group: "Colors", label: "Relay", help: "", default: "", placeholder: sectionHex("relay"), when: SECTIONS_ON },
	{ key: "appearance.identityColor", type: "color", group: "Colors", label: "Directory, profiles and register", help: "", default: "", placeholder: sectionHex("identity"), when: SECTIONS_ON },
	{ key: "appearance.paymentsColor", type: "color", group: "Colors", label: "Payments", help: "Lightning in the home drawing and in the docs.", default: "", placeholder: sectionHex("pay"), when: SECTIONS_ON },
	{
		key: "appearance.background", type: "choice", group: "Style", label: "Background", help: "",
		options: [{ value: "plain", label: "Plain" }, { value: "tinted", label: "Tinted", help: "A touch of the accent color" }, { value: "gradient", label: "Soft gradient", help: "A glow at the top of the page" }], default: DEFAULT_LOOK.background,
	},
	{
		key: "appearance.fonts", type: "choice", group: "Style", label: "Fonts", help: "",
		options: [
			{ value: "geist", label: "Wide headings", help: "Archivo and Geist" },
			{ value: "plain", label: "One font", help: "Geist everywhere" },
			{ value: "condensed", label: "Narrow headings", help: "Archivo narrow and Geist" },
			{ value: "serif", label: "Serif headings", help: "The serif of each device, and Geist" },
			{ value: "mono", label: "Code headings", help: "Geist Mono and Geist" },
			{ value: "system", label: "System", help: "The font of each device" },
		], default: DEFAULT_LOOK.fonts,
	},
	{
		key: "appearance.corners", type: "choice", group: "Style", label: "Corners", help: "",
		options: [{ value: "square", label: "Square" }, { value: "soft", label: "Soft" }, { value: "round", label: "Round" }], default: DEFAULT_LOOK.corners,
	},
	{
		key: "appearance.homeCover", type: "choice", group: "Style", label: "Home cover", help: "What goes next to the title of the home page.",
		options: [{ value: "network", label: "Network drawing" }, { value: "image", label: "Your image" }, { value: "none", label: "Nothing" }], default: DEFAULT_LOOK.homeCover,
	},
	{ key: "appearance.server.logo.light", type: "file", group: "Images", label: "Logo for light", help: "SVG, PNG, JPG or WebP, with a transparent background. Shown 40 px high.", default: "", accept: ".svg,.png,.jpg,.jpeg,.webp", preview: "/static/resources/appearance-server-logo-light.png" },
	{ key: "appearance.server.logo.dark", type: "file", group: "Images", label: "Logo for dark", help: "The same logo in light colors.", default: "", accept: ".svg,.png,.jpg,.jpeg,.webp", preview: "/static/resources/appearance-server-logo-dark.png", previewDark: true },
	{ key: "appearance.site.icon", type: "file", group: "Images", label: "Site icon", help: "For the browser tab and the installed app. A square image of 512 px or more, or an SVG.", default: "", accept: ".svg,.png,.jpg,.jpeg,.webp", preview: "/static/resources/android-chrome-192x192.png" },
	{ key: "appearance.home.cover", type: "file", group: "Images", label: "Cover image", help: "Fades into the page on the side of the title. 1600 px wide or more.", default: "", accept: ".png,.jpg,.jpeg,.webp", preview: "/static/resources/appearance-home-cover.webp", when: { key: "appearance.homeCover", is: "image" } },
];

/** The look a preset gives. */
const presetLook = (preset: AppearancePreset): Look => readLook(preset.fills as unknown as { [key: string]: unknown });

/**
 * The theme these values are, untouched, or "" when something was changed.
 * @param values - The appearance section of the config.
 */
const presetOf = (values: { [key: string]: unknown }): string => {
	const own = { accentColor: DEFAULT_ACCENT_HEX, ...ownSections };
	const flat = (look: Look): string => JSON.stringify(Object.entries(look).filter(([key]) => key != "homeCover").map(([key, value]) => {
		// Without section colors, which ones are set changes nothing.
		if (!look.sectionColors && key in ownSections) return [key, ""];
		return [key, value || own[key as keyof typeof own] || value];
	}));
	const now = flat(readLook(values));
	return appearancePresets.find(preset => flat(presetLook(preset)) == now)?.name || "";
};

/**
 * Whether an appearance setting can take a value.
 * @param name - Dotted path of the setting.
 * @returns Why not, "" when it can or when it isn't one of these.
 */
const appearanceProblem = (name: string, value: unknown): string => {
	const field = appearanceFields.find(f => f.key == name);
	if (field?.type == "color" && value != "" && (typeof value != "string" || !parseHex(value))) return "It has to be a hex color, like #a575ff";
	if (field?.type == "choice" && !field.options?.some(option => option.value === value)) return `It has to be one of: ${field.options?.map(option => option.value).join(", ")}`;
	return "";
};

export { appearanceFields, appearancePresets, appearanceProblem, presetLook, presetOf, LOOK_OPTIONS };
export type { AppearanceField, AppearanceOption, AppearancePreset };
