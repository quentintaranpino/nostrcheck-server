// What can be set about how the site looks: the fields of the settings page and
// the themes to start from. Plain data, read by the server (validation) and by
// the browser (settings page, preview), so no imports with side effects.
import { DEFAULT_BLOCK } from "./customblock.js";
import { DEFAULT_ACCENT_HEX, DEFAULT_LOOK, LOOK_OPTIONS, readLook, sectionHex, type Look } from "./theme.js";

interface AppearanceOption {
	value: string;
	label: string;
	help?: string;
	// order: the group with its settings, opened from its row.
	edit?: string;
}

interface AppearanceField {
	// Dotted path in the config; for a file, the name its upload goes with.
	key: string;
	type: "switch" | "color" | "choice" | "text" | "file" | "order" | "markdown";
	label: string;
	help: string;
	group: "Theme" | "Colors" | "Style" | "Name and logo" | "Home cover" | "Home page" | "Custom block" | "Gallery" | "Directory" | "Relay";
	options?: AppearanceOption[];
	default: string | boolean | string[];
	// The color in use while the field is empty.
	placeholder?: string;
	// The field only means something while another one has this value.
	when?: { key: string; is: string | boolean };
	// Files: what the picker accepts and where the current one is served.
	accept?: string;
	preview?: string;
	// Files: what it says while nothing is uploaded.
	nothing?: string;
	// Show the sample on a dark ground.
	previewDark?: boolean;
}

// What a theme leaves alone.
const OWN_CHOICES = ["homeCover", "galleryLayout", "galleryHours", "directoryLayout", "directoryOrder", "relayLayout", "relayOrder", "homeSections"] as const;
type OwnChoice = typeof OWN_CHOICES[number];

interface AppearancePreset {
	name: string;
	label: string;
	help: string;
	// What it fills, by config key without "appearance.". The home cover and the gallery stay as they are.
	fills: Omit<Look, OwnChoice> & { theme: string };
}

const SECTIONS_ON = { key: "appearance.sectionColors", is: true };

/** The section colours as they come, written out: a preset has to undo the ones before it. */
const ownSections = { mediaColor: sectionHex("media"), relayColor: sectionHex("relay"), identityColor: sectionHex("identity"), paymentsColor: sectionHex("pay") };
const preset = (name: string, label: string, help: string, changes: Partial<AppearancePreset["fills"]>): AppearancePreset => {
	const look: Partial<Look> = { ...DEFAULT_LOOK };
	for (const key of OWN_CHOICES) delete look[key];
	return { name, label, help, fills: { ...(look as Omit<Look, OwnChoice>), accentColor: DEFAULT_ACCENT_HEX, ...ownSections, ...changes, theme: name } };
};

const appearancePresets: AppearancePreset[] = [
	preset("nostrcheck", "Nostrcheck", "", {}),
	preset("terminal", "Terminal", "", {
		accentColor: "#3fbf6b", sectionColors: false, background: "tinted", fonts: "mono", corners: "square", colorMode: "dark",
	}),
	preset("ocean", "Ocean", "", {
		accentColor: "#1c9bd8", background: "gradient", fonts: "plain", corners: "soft", mediaColor: "#5b8def", relayColor: "#17b3a3", identityColor: "#1c9bd8", paymentsColor: "#e9a23b",
	}),
	preset("coral", "Coral", "", {
		accentColor: "#ff6b57", background: "gradient", fonts: "plain", corners: "round", mediaColor: "#ff8a3d", relayColor: "#2fb39a", identityColor: "#ff6b57", paymentsColor: "#f0b429",
	}),
	preset("ink", "Ink", "", {
		accentColor: "#111111", sectionColors: false, background: "plain", fonts: "condensed", corners: "square",
	}),
];

const appearanceFields: AppearanceField[] = [
	{
		key: "appearance.theme", type: "choice", group: "Theme", label: "Theme",
		help: "A starting point. You can change anything after.",
		options: appearancePresets.map(({ name, label, help }) => ({ value: name, label, help: help || undefined })), default: "nostrcheck",
	},
	{
		key: "appearance.colorMode", type: "choice", group: "Theme", label: "Light or dark",
		help: "What a visitor sees first.",
		options: [{ value: "system", label: "Same as their device" }, { value: "light", label: "Light" }, { value: "dark", label: "Dark" }], default: DEFAULT_LOOK.colorMode,
	},
	{ key: "appearance.accentColor", type: "color", group: "Colors", label: "Accent color", help: "Adjusted in light and dark so it stays readable.", default: "", placeholder: DEFAULT_ACCENT_HEX },
	{ key: "appearance.sectionColors", type: "switch", group: "Colors", label: "A color for each section", help: "Off: the whole site uses the accent.", default: true },
	{ key: "appearance.mediaColor", type: "color", group: "Colors", label: "Gallery and upload", help: "", default: "", placeholder: sectionHex("media"), when: SECTIONS_ON },
	{ key: "appearance.relayColor", type: "color", group: "Colors", label: "Relay", help: "", default: "", placeholder: sectionHex("relay"), when: SECTIONS_ON },
	{ key: "appearance.identityColor", type: "color", group: "Colors", label: "Directory, profiles and register", help: "", default: "", placeholder: sectionHex("identity"), when: SECTIONS_ON },
	{ key: "appearance.paymentsColor", type: "color", group: "Colors", label: "Payments", help: "In the home drawing and the docs.", default: "", placeholder: sectionHex("pay"), when: SECTIONS_ON },
	{
		key: "appearance.background", type: "choice", group: "Style", label: "Background", help: "",
		options: [{ value: "plain", label: "Plain" }, { value: "tinted", label: "Tinted" }, { value: "gradient", label: "Soft gradient" }], default: DEFAULT_LOOK.background,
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
	{ key: "appearance.siteName", type: "text", group: "Name and logo", label: "Site name", help: "Empty uses the hostname.", default: "" },
	{ key: "appearance.server.logo.light", type: "file", group: "Name and logo", label: "Logo for light", help: "SVG, PNG, JPG or WebP. Transparent background.", default: "", accept: ".svg,.png,.jpg,.jpeg,.webp", preview: "/static/resources/appearance-server-logo-light.png" },
	{ key: "appearance.server.logo.dark", type: "file", group: "Name and logo", label: "Logo for dark", help: "In light colors.", default: "", accept: ".svg,.png,.jpg,.jpeg,.webp", preview: "/static/resources/appearance-server-logo-dark.png", previewDark: true },
	{ key: "appearance.site.icon", type: "file", group: "Name and logo", label: "Site icon", help: "For the browser tab and the app. Square, 512 px or more, or SVG.", default: "", accept: ".svg,.png,.jpg,.jpeg,.webp", preview: "/static/resources/android-chrome-192x192.png" },
	{
		key: "appearance.homeCover", type: "choice", group: "Home cover", label: "What it shows", help: "Next to the title of the home page.",
		options: [{ value: "network", label: "Network drawing" }, { value: "image", label: "Your image" }, { value: "none", label: "Nothing" }], default: DEFAULT_LOOK.homeCover,
	},
	{ key: "appearance.home.cover", type: "file", group: "Home cover", label: "Cover image", help: "1600 px wide or more.", default: "", accept: ".png,.jpg,.jpeg,.webp", preview: "/static/resources/appearance-home-cover.webp", nothing: "Nothing uploaded. The home page shows the network drawing until you choose a file.", when: { key: "appearance.homeCover", is: "image" } },
	{
		key: "appearance.homeSections", type: "order", group: "Home page", label: "What goes under the cover", help: "Drag them or use the arrows to change the order.",
		options: [
			{ value: "connect", label: "Connect your client", help: "The addresses of the relay and the file hosting, ready to copy" },
			{ value: "custom", label: "Custom block", help: "Your own text and pictures. It comes with what Nostr is", edit: "custom-block" },
			{ value: "relay", label: "The relay today", help: "What arrived in the last 24 hours, by the hour" },
			{ value: "files", label: "Recent files", help: "The latest public ones" },
			{ value: "popular", label: "Most seen files", help: "The public ones with more downloads in the last 7 days" },
			{ value: "notes", label: "Recent notes", help: "The latest of the relay" },
			{ value: "people", label: "New people", help: "The latest to get an address" },
		], default: DEFAULT_LOOK.homeSections,
	},
	{
		key: "appearance.homeBlockLayout", type: "choice", group: "Custom block", label: "How it goes", help: "",
		options: [{ value: "one", label: "One column" }, { value: "center", label: "Centered" }, { value: "right", label: "Pictures right" }, { value: "left", label: "Pictures left" }, { value: "columns", label: "Columns", help: "One for each title" }], default: "one",
	},
	{ key: "appearance.homeBlockText", type: "markdown", group: "Custom block", label: "What it says", help: "Empty, nothing shows.", default: DEFAULT_BLOCK },
	{
		key: "appearance.galleryLayout", type: "choice", group: "Gallery", label: "Files", help: "In the gallery and in profiles.",
		options: [{ value: "rows", label: "Rows", help: "Each file in its shape" }, { value: "grid", label: "Grid", help: "All square" }, { value: "columns", label: "Columns", help: "Same width, their own height" }], default: DEFAULT_LOOK.galleryLayout,
	},
	{ key: "appearance.galleryHours", type: "switch", group: "Gallery", label: "Show the time", help: "A line above the files of each hour. Not in profiles.", default: true },
	{
		key: "appearance.relayLayout", type: "choice", group: "Relay", label: "Notes", help: "On the page of the relay.",
		options: [{ value: "list", label: "List", help: "One under another, whole pictures" }, { value: "cards", label: "Cards", help: "More at a glance" }], default: DEFAULT_LOOK.relayLayout,
	},
	{
		key: "appearance.relayOrder", type: "choice", group: "Relay", label: "Which go first", help: "Active are the ones people answer, share or like today.",
		options: [{ value: "choose", label: "Visitors choose" }, { value: "new", label: "Latest" }, { value: "active", label: "Active" }], default: DEFAULT_LOOK.relayOrder,
	},
	{
		key: "appearance.directoryLayout", type: "choice", group: "Directory", label: "People", help: "In the public directory.",
		options: [{ value: "list", label: "List", help: "One row each" }, { value: "cards", label: "Cards", help: "Larger pictures" }], default: DEFAULT_LOOK.directoryLayout,
	},
	{
		key: "appearance.directoryOrder", type: "choice", group: "Directory", label: "Who goes first", help: "",
		options: [{ value: "choose", label: "Visitors choose" }, { value: "active", label: "Active lately" }, { value: "new", label: "Newest" }], default: DEFAULT_LOOK.directoryOrder,
	},
];

/** The look a preset gives. */
const presetLook = (preset: AppearancePreset): Look => readLook(preset.fills as unknown as { [key: string]: unknown });

/**
 * The theme these values are, untouched, or "" when something was changed.
 * @param values - The appearance section of the config.
 */
const presetOf = (values: { [key: string]: unknown }): string => {
	const own = { accentColor: DEFAULT_ACCENT_HEX, ...ownSections };
	const flat = (look: Look): string => JSON.stringify(Object.entries(look).filter(([key]) => !(OWN_CHOICES as readonly string[]).includes(key)).map(([key, value]) => {
		// Without section colors, which ones are set changes nothing.
		if (!look.sectionColors && key in ownSections) return [key, ""];
		return [key, value || own[key as keyof typeof own] || value];
	}));
	const now = flat(readLook(values));
	return appearancePresets.find(preset => flat(presetLook(preset)) == now)?.name || "";
};

export { appearanceFields, appearancePresets, presetLook, presetOf, LOOK_OPTIONS };
export type { AppearanceField, AppearanceOption, AppearancePreset };
