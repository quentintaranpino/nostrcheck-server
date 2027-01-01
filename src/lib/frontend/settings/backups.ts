import type { SettingSection } from "./types.js";

const ON = { key: "server.backups.enabled", is: true };

const backups: SettingSection = {
	help: "Copies made without stopping the server, and checked before the old ones go.",
	groups: [{
		fields: [
			{ key: "server.backups.enabled", type: "checkbox", label: "Automatic backups", global: true, help: "You can always make one by hand in the Dashboard." },
			{
				key: "server.backups.every", type: "select", label: "How often", global: true, when: ON,
				options: [{ value: "day", label: "Every day" }, { value: "week", label: "Every week, on Sunday" }, { value: "month", label: "Every month, on day 1" }],
			},
			{ key: "server.backups.time", type: "text", label: "Time", global: true, required: true, when: ON, placeholder: "04:00", help: "In the time zone of the server.", pattern: "([01][0-9]|2[0-3]):[0-5][0-9]", rule: "A time such as 04:00" },
		],
	}, {
		label: "What goes in",
		fields: [
			{ key: "server.backups.relay", type: "checkbox", label: "Events of the relay", global: true },
			{ key: "server.backups.database", type: "checkbox", label: "Database", global: true, help: "Users, payments, bans and the list of files." },
			{ key: "server.backups.settings", type: "checkbox", label: "Settings, logos, texts and plugins", global: true, help: "With the keys of the server." },
			{
				key: "server.backups.files", type: "checkbox", label: "Uploaded files", global: true, help: "Never a banned or hidden one, and if it is banned later it is deleted from the copies too.",
				more: "They are one folder for all the copies, and each one only adds the new ones. Files in an S3 bucket don't go in.",
			},
			{ key: "server.backups.unreviewed", type: "checkbox", label: "Also the ones nobody has reviewed", global: true, when: { key: "server.backups.files", is: true }, help: "Turn it off if the copies leave the server and you review what people upload." },
		],
	}, {
		label: "Where",
		fields: [
			{ key: "server.backups.folder", type: "text", label: "Folder", global: true, required: true, help: "Better on another disk or a mounted NAS. A copy next to the server goes with it." },
			{ key: "server.backups.daily", type: "number", label: "Latest copies to keep", global: true, min: 1, help: "One a day at most. The old ones go after a new one is checked." },
			{ key: "server.backups.weekly", type: "number", label: "Weekly copies to keep", global: true, help: "The first of each week." },
			{ key: "server.backups.monthly", type: "number", label: "Monthly copies to keep", global: true, help: "The first of each month." },
			{ key: "server.backups.minFreeGB", type: "number", label: "Free space to leave (GB)", global: true, help: "With less than this it makes no copy and tells you." },
			{
				key: "server.backups.locked", type: "checkbox", label: "Lock them with a password", global: true, help: "For copies that leave the server. Nobody can open them without it, not even you.",
				note: { tone: "warning", edited: "on", text: "Write the password too. Until there is one, no copy is made." },
			},
			{ key: "server.backups.password", type: "password", label: "Password", global: true, when: { key: "server.backups.locked", is: true }, help: "Keep it somewhere else too. Older copies need the one they were made with." },
		],
	}],
};

export { backups };
