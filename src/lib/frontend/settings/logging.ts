import type { SettingSection } from "./types.js";

const logging: SettingSection = {
	groups: [{
		fields: [
			{
				key: "logger.minLevel", type: "select", label: "Log level", global: true,
				help: "The lowest level written. Applies after a restart.",
				options: [{ value: "2", label: "Debug" }, { value: "3", label: "Info" }, { value: "4", label: "Warning" }, { value: "5", label: "Error" }],
			},
			{ key: "logger.sendDM", type: "checkbox", label: "Send errors by DM", global: true, help: "The same error is sent once an hour at most." },
			{
				key: "logger.sendPubkey", type: "text", label: "Who receives them", global: true,
				help: "Public key in hex. Empty: the server's own.",
				when: { key: "logger.sendDM", is: true },
			},
		],
	}],
};

export { logging };
