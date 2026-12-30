import type { Setting, SettingGroup, When } from "./types.js";

/**
 * The AI model a check asks by API. Each check has its own.
 * @param key - Where the config keeps it.
 * @param when - When it is the one in use.
 * @param guide - What is said of the instructions.
 * @param global - Whether every domain uses the same one.
 */
const modelGroup = (key: string, when: When, guide: Pick<Setting, "help" | "more">, global: boolean): SettingGroup => ({
	when,
	fields: [
		{ key: `${key}.endpoint`, type: "text", label: "Address of the model", global, placeholder: "http://localhost:11434/v1", help: "With the chat format of OpenAI. Outside your network it has to start with https.", pattern: "(https?://\\S+)?", rule: "An address that starts with http:// or https://" },
		{ key: `${key}.model`, type: "text", label: "Name of the model", global },
		{ key: `${key}.apikey`, type: "password", label: "API key", global, help: "Empty if it doesn't need one." },
		{ key: `${key}.dailyLimit`, type: "number", label: "Questions per day", global: true, min: 0, help: "0 for no limit. After it, no more opinions that day." },
		{ key: `${key}.guide`, type: "textarea", label: "What the model is asked", global, required: true, rows: 5, ...guide },
	],
	partial: "llm",
});

export { modelGroup };
