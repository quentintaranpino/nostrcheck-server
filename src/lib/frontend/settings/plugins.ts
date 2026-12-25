import type { SettingSection } from "./types.js";

const plugins: SettingSection = {
	help: "Your own checks on uploads and relay events. Each one accepts or refuses.",
	groups: [{
		fields: [
			{ key: "plugins.path", type: "fixed", label: "Folder", global: true, help: "Set in config/local.json." },
		],
	}, {
		label: "In the folder",
		fields: [],
		partial: "plugins",
	}],
};

export { plugins };
