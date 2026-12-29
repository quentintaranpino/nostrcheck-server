import type { SettingSection } from "./types.js";

const server: SettingSection = {
	groups: [{
		fields: [
			{
				key: "autoLogin", type: "checkbox", label: "Auto-login", global: true,
				help: "Everyone who opens the site is an administrator.",
				note: { tone: "danger", text: "For the first setup only. Turn it off once you have your own admin user." },
			},
			{
				key: "multiTenancy", type: "checkbox", label: "Settings per domain", global: true,
				help: "Each domain can have its own settings (multi-tenancy).",
			},
			{
				key: "environment", type: "choice", label: "Environment", global: true,
				help: "Applies after a restart.",
				options: [{ value: "development", label: "Development" }, { value: "production", label: "Production" }],
				note: { tone: "danger", text: "In production without HTTPS you can't log in. Set up HTTPS first." },
			},
			{
				key: "server.host", type: "text", label: "Hostname", required: true, placeholder: "example.com",
				help: "The public domain of the server, without https://.",
			},
			{
				key: "server.statusPage", type: "text", label: "Status page", placeholder: "https://status.example.com",
				help: "A page elsewhere that says whether the server is up. Linked at the foot of every page.",
				pattern: "\\s*(https://\\S+)?\\s*", rule: "It has to start with https://",
			},
			{ key: "server.pubkey", type: "text", label: "Server public key", required: true, help: "In hex." },
			{
				key: "server.secretKey", type: "password", label: "Server secret key", required: true,
				help: "In hex.",
				note: { tone: "warning", text: "Change both keys together: they have to be a pair." },
			},
			{
				key: "server.updateSource", type: "text", label: "Update check URL", global: true,
				placeholder: "https://api.github.com/repos/<owner>/<repo>/releases/latest",
				help: "Where new versions are looked for.",
				more: "It has to answer JSON with a tag_name, like the GitHub releases API.",
			},
			{
				key: "redis.expireTime", type: "number", reads: "seconds", label: "Cache time (seconds)", global: true, placeholder: "300",
				help: "300 to 600 is a good range. Saving it empties the cache.",
			},
		],
	}],
};

export { server };
