import type { SettingGroup, When } from "./types.js";

/**
 * The AI model a check asks by API. Each check has its own.
 * @param key - Where the config keeps it.
 * @param when - When it is the one in use.
 * @param about - What it does with it, in a sentence.
 * @param more - What few people need to know of it.
 * @param global - Whether every domain uses the same one.
 */
const modelGroup = (key: string, when: When, about: string, global: boolean, more?: string): SettingGroup => ({
	label: "The AI model",
	inner: true,
	help: about,
	when,
	fields: [
		{ key: `${key}.endpoint`, type: "text", label: "Address", global, placeholder: "http://localhost:11434/v1", help: "Where it answers, in the chat format of OpenAI. Outside your network, with https.", pattern: "(https?://\\S+)?", rule: "An address that starts with http:// or https://" },
		{ key: `${key}.model`, type: "text", label: "Name", global, placeholder: "qwen2.5vl:7b", help: "As its service calls it." },
		{ key: `${key}.apikey`, type: "password", label: "API key", global, help: "Empty if it doesn't need one." },
		{ key: `${key}.dailyLimit`, type: "number", label: "Questions per day", global: true, min: 0, help: "0 for no limit. After it, no more opinions that day." },
		{ key: `${key}.guide`, type: "textarea", label: "What it is asked", global, required: true, rows: 5, more },
	],
	partial: "llm",
});

export { modelGroup };
