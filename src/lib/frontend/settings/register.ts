import type { SettingSection } from "./types.js";

const register: SettingSection = {
	groups: [{
		fields: [
			{ key: "register.minUsernameLength", type: "number", label: "Shortest username" },
			{ key: "register.maxUsernameLength", type: "number", label: "Longest username" },
			{ key: "register.minPasswordLength", type: "number", label: "Shortest password" },
			{ key: "register.requireinvite", type: "checkbox", label: "By invitation only", help: "Registering asks for an invite code." },
		],
	}],
};

export { register };
