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
			{ key: "security.relay.maxMessageBurst", type: "number", label: "Relay messages at once", global: true, min: 1, placeholder: "300", help: "Apps ask for a lot when they open. After that, the ones per minute." },
		],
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
