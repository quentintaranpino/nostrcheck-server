import { ALWAYS_ON } from "../../config/modules.js";
import { moduleWords } from "../modules.js";
import type { Setting, SettingSection } from "./types.js";

// In the order they are shown. Plugins has its switch with the plugins (plugins.ts).
const SHOWN = ["media", "nostraddress", "register", "relay", "lightning", "payments", "frontend"];

// The ones with a page of settings of their own.
const PAGES: { [name: string]: string } = { media: "media", nostraddress: "addresses", register: "register", relay: "relay", payments: "payments", frontend: "appearance" };

const MORE: { [name: string]: Partial<Setting> } = {
	register: { note: {
		tone: "info", text: "Without Nostr addresses, people get an account but not an address.",
		when: { key: "server.availableModules.nostraddress.enabled", is: false },
	} },
	relay: { note: { tone: "info", text: "To start, the relay needs the server restarted.", edited: "on" } },
	payments: { ask: {
		value: "false", title: "Turn payments off?", go: "Turn off",
		text: "Names and files that cost sats become free, and people can't add to their balance or use it until payments are on again.",
	} },
	frontend: { ask: {
		value: "false", title: "Turn the website off?", go: "Turn off",
		text: "Every page goes, also signing in, the dashboard and these settings. The website of one domain comes back from the settings of another. The one of the whole server only from config/local.json, with server.availableModules.frontend.enabled and a restart.",
	} },
};

const modules = (config: any): SettingSection => {
	const available = config?.server?.availableModules || {};
	const others = Object.keys(available).filter(name => !SHOWN.includes(name) && !ALWAYS_ON.includes(name) && name != "plugins");
	return {
		help: "What this server does. Turn off what you don't offer.",
		groups: [{ fields: [...SHOWN.filter(name => available[name]), ...others].map(name => ({
			key: `server.availableModules.${name}.enabled`,
			type: "checkbox",
			label: moduleWords[name]?.[0] || name,
			help: moduleWords[name]?.[1] || available[name]?.description || "",
			page: PAGES[name],
			...MORE[name],
		})) }],
	};
};

export { modules };
