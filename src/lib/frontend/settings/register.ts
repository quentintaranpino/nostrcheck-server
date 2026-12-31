import { isOn } from "../../config/modules.js";
import type { Setting, SectionDefinition } from "./types.js";
import { modelGroup } from "./model.js";

// Only what the server has can be offered.
const offers = (config: any): Setting[] => {
	const on = (name: string): boolean => isOn(config?.server?.availableModules, name);
	return [
		...(on("relay") ? [{ key: "register.offerRelay", type: "checkbox", label: "Offer the relay" } as Setting] : []),
		...(on("media") ? [{ key: "register.offerFiles", type: "checkbox", label: "Offer the file hosting" } as Setting] : []),
	];
};

const register: SectionDefinition = config => ({
	groups: [{
		fields: [
			{ key: "register.minUsernameLength", type: "number", label: "Shortest username" },
			{ key: "register.maxUsernameLength", type: "number", label: "Longest username" },
			{ key: "register.minPasswordLength", type: "number", label: "Shortest password" },
			{ key: "register.requireinvite", type: "checkbox", label: "By invitation only", help: "Registering asks for an invite code." },
			{ key: "register.invitesPerUser", type: "number", label: "Invites per user", min: 0, help: "With the one above on, how many each user can make from their account. 0: only admins." },
			{ key: "register.assistants", type: "checkbox", label: "Answer AI assistants", help: "They can ask if a name is free and what it costs. Registering is still up to the person." },
		],
	}, {
		label: "Check people",
		fields: [
			{ key: "security.doubts.enabled", type: "checkbox", label: "Look for addresses in doubt", global: true, help: "Once a day. It only shows them to you, nobody is switched off." },
			{
				key: "security.doubts.type", type: "choice", label: "Who looks", global: true,
				options: [{ value: "local", label: "This server" }, { value: "llm", label: "This server and an AI" }],
				help: "This server finds them with its rules. The AI tells you what it thinks of each one.",
				when: { key: "security.doubts.enabled", is: true },
			},
			{
				key: "security.doubts.relays", type: "list", label: "Other relays to look at", global: true, placeholder: "wss://relay.example.com", help: "Up to five. Without any, only the relay of this server.", max: 5, pattern: "wss://[^\\s,]+", rule: "It has to start with wss://",
				when: { key: "security.doubts.enabled", is: true },
			},
		],
	}, modelGroup("security.doubts.llm", { key: "security.doubts.type", is: "llm" }, "It gets a summary of what was found, the public profiles and some public notes.", true),
	...(offers(config).length ? [{
		label: "Nostr lists of your users",
		help: "Offered when they register and once in their account. Their list only changes when they sign it.",
		fields: offers(config),
	}] : [])],
});

export { register };
