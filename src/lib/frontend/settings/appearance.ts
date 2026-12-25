import type { SettingSection } from "./types.js";

const appearance: SettingSection = {
	groups: [{
		fields: [
			{ key: "appearance.siteName", type: "text", label: "Site name", placeholder: "Nostrcheck.me", help: "Empty uses the hostname." },
			{
				key: "appearance.accentColor", type: "color", label: "Accent color", placeholder: "#a575ff",
				help: "Links, buttons and the current tab. Adjusted so it stays readable in light and dark.",
			},
			{
				key: "appearance.server.logo.light", type: "file", label: "Logo, light theme",
				help: "With a transparent background.",
				preview: { src: "/static/resources/appearance-server-logo-light.png", width: 180, height: 61 },
			},
			{
				key: "appearance.server.logo.dark", type: "file", label: "Logo, dark theme",
				preview: { src: "/static/resources/appearance-server-logo-dark.png", width: 180, height: 61, dark: true },
			},
		],
	}],
};

export { appearance };
