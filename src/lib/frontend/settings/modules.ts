import { moduleWords } from "../modules.js";
import type { SettingSection } from "./types.js";

// The ones a domain can turn on or off for itself.
const PER_DOMAIN = ["frontend", "media", "lightning", "nostraddress", "plugins", "register", "relay", "verify", "payments"];

// What people come for; the rest is how the server runs.
const SERVICES = ["media", "nostraddress", "register", "relay", "lightning", "payments"];

// The ones with a page of settings of their own.
const PAGES: { [name: string]: string } = { media: "media", register: "register", relay: "relay", payments: "payments", plugins: "plugins", security: "security", frontend: "appearance" };

const modules = (config: any): SettingSection => {
	const available = config?.server?.availableModules || {};
	const tile = (name: string) => ({
		key: `server.availableModules.${name}.enabled`,
		type: "checkbox" as const,
		label: moduleWords[name]?.[0] || name,
		help: moduleWords[name]?.[1] || available[name]?.description || "",
		global: !PER_DOMAIN.includes(name),
		page: PAGES[name],
	});
	return {
		help: "What this server does. A module that is off doesn't answer.",
		groups: [
			{ label: "Services", fields: SERVICES.filter(name => available[name]).map(tile) },
			{ label: "The server itself", fields: Object.keys(available).filter(name => !SERVICES.includes(name)).map(tile) },
		].filter(group => group.fields.length > 0),
	};
};

export { modules };
