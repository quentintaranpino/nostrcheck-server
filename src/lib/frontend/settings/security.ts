import type { SettingSection } from "./types.js";

const security: SettingSection = {
	groups: [{
		label: "Limits per visitor",
		help: "They apply after a restart.",
		fields: [
			{ key: "security.maxDefaultRequestMinute", type: "number", label: "Requests per minute", global: true, min: 1, placeholder: "300", help: "Too low locks you out too." },
			{ key: "security.media.maxUploadsMinute", type: "number", label: "Uploads per minute", global: true, placeholder: "10" },
			{ key: "security.register.maxRegisterDay", type: "number", label: "Registrations per day", global: true, placeholder: "2" },
			{ key: "security.register.maxFreeRegisterMonth", type: "number", label: "Free addresses per month", global: true, min: 0, placeholder: "5", help: "For each connection, on domains that don't charge. 0 for no limit." },
			{ key: "security.relay.maxMessageMinute", type: "number", label: "Relay messages per minute", global: true, placeholder: "600" },
		],
	}, {
		label: "Addresses",
		fields: [
			{ key: "security.doubts.enabled", type: "checkbox", label: "Look for addresses in doubt", global: true, help: "Once a day. It only shows them to you, nobody is switched off." },
			{
				key: "security.doubts.type", type: "choice", label: "Who looks at them", global: true,
				options: [{ value: "local", label: "The rules of this server" }, { value: "llm", label: "The rules and an AI model" }],
				help: "The model only gives its opinion of the ones the rules find.",
				when: { key: "security.doubts.enabled", is: true },
			},
			{ key: "security.doubts.guide", type: "textarea", label: "What the model is asked", help: "It gets the names, their public profiles and some public notes.", global: true, required: true, rows: 5, when: { key: "security.doubts.type", is: "llm" } },
		],
	}, {
		label: "AI model by API",
		help: "Check people and Check files can use it. On this network or outside, with the chat format of OpenAI.",
		fields: [
			{ key: "security.llm.endpoint", type: "text", label: "Address", global: true, placeholder: "http://localhost:11434/v1", help: "Outside your network it has to start with https.", pattern: "(https?://\\S+)?", rule: "An address that starts with http:// or https://" },
			{ key: "security.llm.model", type: "text", label: "Model", global: true, help: "For files it has to understand images." },
			{ key: "security.llm.apikey", type: "password", label: "API key", global: true, help: "Empty if it doesn't need one." },
			{ key: "security.llm.dailyLimit", type: "number", label: "Questions per day", global: true, min: 0, help: "0 for no limit. After it, everything waits for you." },
		],
		partial: "llm",
	}, {
		label: "Cloudflare",
		fields: [
			{ key: "security.cloudflare.enabled", type: "checkbox", label: "Block banned IPs at Cloudflare", global: true, help: "Before they reach this server." },
		],
	}, {
		when: { key: "security.cloudflare.enabled", is: true },
		fields: [
			{ key: "security.cloudflare.accountId", type: "text", label: "Account ID", global: true, placeholder: "32 hex characters", help: "In the address of your dashboard: dash.cloudflare.com/<account id>." },
			{
				key: "security.cloudflare.apiToken", type: "password", label: "API token", global: true,
				help: "With cache purge permission, banned and deleted files disappear from Cloudflare at once.",
				more: "For the list: Account Filter Lists, Edit. For the rules: Zone, Read and Zone WAF, Edit. For the purge: Zone, Read and Cache Purge, Purge.",
			},
			{
				key: "security.cloudflare.listName", type: "text", label: "List name", global: true, placeholder: "nostrcheck_banned",
				help: "The list is created for you.",
				pattern: "([a-z0-9_]{1,50})?", rule: "Lowercase letters, numbers and underscores, up to 50",
			},
		],
		partial: "cloudflare",
	}],
};

export { security };
