import type { Setting, SettingSection } from "./types.js";

const NAMES: { [page: string]: string } = { home: "Home", login: "Login", register: "Register", gallery: "Gallery", directory: "Directory", tools: "Tools", dashboard: "Dashboard", settings: "Settings", docs: "Docs", tos: "Terms of Service", privacy: "Privacy", legal: "Legal", profile: "Profile", cdn: "Upload", relay: "Relay" };

// /converter only redirects to /tools now; its entry stays in old configs.
const SKIP = ["converter"];
// A profile takes its title and description from the person, whatever is written here.
const OWN_WORDS = ["profile"];
// Never indexed.
const PRIVATE = ["dashboard", "settings"];

// The ones a site can do without. The others go with their module.
const CAN_GO = ["docs", "tools"];

// Only some pages have these.
const EXTRAS: { [field: string]: Omit<Setting, "key"> } = {
	pageTitle: { type: "text", reads: "snippets", label: "Heading" },
	pageSubtitle: { type: "text", reads: "snippets", label: "Line under the heading" },
	intro: { type: "textarea", reads: "snippets", label: "Intro", help: "Two or three plain sentences. Search engines and AI assistants read them.", rows: 4 },
};

// One group per page of the config, so a page added there gets its fields here.
const pages = (config: any): SettingSection => {
	const stored = config?.appearance?.pages || {};
	const list = Object.keys(stored).filter(page => !SKIP.includes(page) && stored[page] != null && typeof stored[page] == "object");
	return {
		help: "How each page shows in search results, and the ones you can do without.",
		jump: true,
		groups: [{
			label: "Snippets", id: "page-snippets", fields: [], partial: "snippets",
			help: "Write one of these in any text below, brackets included, and visitors get its value. Under each text you see how it ends up.",
		}, ...list.map(page => {
			const label = NAMES[page] || page.charAt(0).toUpperCase() + page.slice(1);
			const key = (field: string): string => `appearance.pages.${page}.${field}`;
			const fields: Setting[] = [];
			if (CAN_GO.includes(page)) fields.push({ key: key("enabled"), type: "checkbox", label: `Show the ${label} page`, help: "Off, it leaves the menu and its address answers not found.", fallback: true });
			if (!OWN_WORDS.includes(page)) fields.push(
				{ key: key("title"), type: "text", reads: "snippets", label: "Title", placeholder: `${label} - {server.host}` },
				{ key: key("description"), type: "text", reads: "snippets", label: "Description" });
			if (!PRIVATE.includes(page)) fields.push({ key: key("noindex"), type: "checkbox", label: "Hide from search engines" });
			for (const field of Object.keys(EXTRAS)) if (field in stored[page]) fields.push({ ...EXTRAS[field], key: key(field) });
			return { label, id: `page-${page}`, fields };
		})],
	};
};

export { pages };
