import type { Setting, SectionDefinition } from "./types.js";

// Only what the server has can be offered.
const offers = (config: any): Setting[] => {
	const on = (name: string): boolean => config?.server?.availableModules?.[name]?.enabled == true;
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
		],
	}, ...(offers(config).length ? [{
		label: "Nostr lists of your users",
		help: "Offered when they register and once in their account. Their list only changes when they sign it.",
		fields: offers(config),
	}] : [])],
});

export { register };
