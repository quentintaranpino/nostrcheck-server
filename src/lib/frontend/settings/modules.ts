import { moduleWords } from "../modules.js";
import type { SettingSection } from "./types.js";

// The ones a domain can turn on or off for itself.
const PER_DOMAIN = ["frontend", "media", "lightning", "nostraddress", "plugins", "register", "relay", "verify", "payments"];

const modules = (config: any): SettingSection => {
	const available = config?.server?.availableModules || {};
	return {
		help: "What this server does. A module that is off doesn't answer.",
		groups: [{
			fields: Object.keys(available).map(name => ({
				key: `server.availableModules.${name}.enabled`,
				type: "checkbox" as const,
				label: moduleWords[name]?.[0] || name,
				help: moduleWords[name]?.[1] || available[name]?.description || "",
				global: !PER_DOMAIN.includes(name),
			})),
		}],
	};
};

export { modules };
