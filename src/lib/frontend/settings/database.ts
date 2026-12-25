import type { SettingSection } from "./types.js";

const database: SettingSection = {
	note: { tone: "warning", text: "With a wrong value the server doesn't start. Changes apply after a restart." },
	groups: [{
		fields: [
			{ key: "database.host", type: "text", label: "Host", global: true, required: true },
			{ key: "database.database", type: "text", label: "Name", global: true, required: true },
			{ key: "database.user", type: "text", label: "User", global: true, required: true },
			{ key: "database.password", type: "password", label: "Password", global: true, required: true },
		],
	}],
};

export { database };
