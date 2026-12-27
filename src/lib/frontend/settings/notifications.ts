import type { SettingSection } from "./types.js";

const ON = { key: "notifications.enabled", is: true };

const notifications: SettingSection = {
	help: "What is sent to you. The audit log records everything either way.",
	groups: [{
		fields: [
			{ key: "notifications.enabled", type: "checkbox", label: "Send notifications", global: true },
			{ key: "notifications.webhook.url", type: "text", label: "Webhook URL", global: true, placeholder: "https://example.com/alerts", help: "Where they are sent, as JSON.", when: ON },
		],
	}, {
		when: { key: "notifications.webhook.url", not: "" },
		fields: [
			{
				key: "notifications.webhook.secret", type: "password", label: "Webhook secret", global: true,
				help: "Signs each one, so you know it comes from this server.",
				more: "HMAC-SHA256 of the body, in the X-Nostrcheck-Signature header.",
			},
			{ key: "notifications.timeout", type: "number", reads: "ms", label: "Wait for an answer (ms)", global: true },
			{ key: "notifications.retries", type: "number", label: "Attempts", global: true },
			{ key: "notifications.maxPerMinute", type: "number", label: "At most, per minute", global: true, help: "The rest wait their turn." },
			{ key: "notifications.reporter.enabled", type: "checkbox", label: "Report to the authorities", global: true, help: "Not available yet: turning it on sends nothing." },
		],
	}, {
		label: "Notify me about",
		when: ON,
		fields: [
			{ key: "notifications.events.csam_report", type: "checkbox", label: "CSAM reports", global: true, help: "The most urgent. The file is already hidden." },
			{ key: "notifications.events.illegal_report", type: "checkbox", label: "Reports of illegal files", global: true, help: "The file stays visible until you review it." },
			{ key: "notifications.events.banned_hash_reupload", type: "checkbox", label: "Attempts to upload a banned file", global: true },
			{ key: "notifications.events.banned", type: "checkbox", label: "Bans of files, users and events", global: true },
			{ key: "notifications.dedupeWindow", type: "number", reads: "seconds", label: "Ignore repeats for (seconds)", global: true },
		],
	}],
};

export { notifications };
