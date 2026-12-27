// Refuses, or only accepts, people connecting from some countries.

const PROVIDERS = {
	"ipapi.co": { url: (ip) => `https://ipapi.co/${encodeURIComponent(ip)}/json/`, country: (data) => data.country_code || data.country },
	"ip2location.io": { url: (ip) => `https://api.ip2location.io/?ip=${encodeURIComponent(ip)}`, country: (data) => data.country_code },
	"internetdata.io": { url: (ip) => `https://api.internetdata.io/${encodeURIComponent(ip)}`, country: (data) => data.location?.country },
};

// The server's own network is no country.
const LOCAL = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i;

const DAY = 86400;
// In the worker's memory, so an address already seen costs nothing. Gone when it restarts.
const seen = new Map();

const countryOf = async (ip, ctx) => {
	const provider = PROVIDERS[ctx.settings.provider] ? ctx.settings.provider : "ipapi.co";
	const key = `${provider}:${ip}`;
	const known = seen.get(key);
	if (known && known.until > Date.now()) return known.country;

	let country = await ctx.storage.get(key);
	if (!country) {
		const response = await ctx.fetch(PROVIDERS[provider].url(ip), { timeout: 4000 });
		// Refused or rate limited: asked again next time, nothing is kept.
		if (!response.ok) throw new Error(`${provider} answered ${response.status}`);
		country = String(PROVIDERS[provider].country(response.json()) || "").toUpperCase();
		if (!/^[A-Z]{2}$/.test(country)) throw new Error(`${provider} doesn't know the country of this address`);
		await ctx.storage.set(key, country, DAY);
	}
	if (seen.size >= 5000) seen.clear();
	seen.set(key, { country, until: Date.now() + DAY * 1000 });
	return country;
};

const check = (setting) => async (data, ctx) => {
	if (!ctx.settings[setting]) return true;
	const countries = ctx.settings.countries.map(code => code.toUpperCase());
	if (countries.length == 0 || !data.ip || LOCAL.test(data.ip)) return true;

	const listed = countries.includes(await countryOf(data.ip, ctx));
	return listed == (ctx.settings.mode == "allow") ? true : "not available from your country";
};

export default {
	name: "Country filter",
	description: "Refuses people by the country they connect from, or accepts only some countries. The country comes from an outside service, asked once a day per address.",
	version: "2.0.0",
	author: "nostrcheck",
	permissions: ["network", "storage"],
	order: 10,
	settings: [
		{ key: "mode", type: "choice", label: "Countries in the list", default: "block", options: [{ value: "block", label: "Are refused" }, { value: "allow", label: "Are the only ones accepted" }] },
		{ key: "countries", type: "list", label: "Countries", placeholder: "US, DE, ES", help: "Two-letter codes, separated by commas. Empty: nobody is refused." },
		{ key: "provider", type: "choice", label: "Asks", default: "ipapi.co", options: Object.keys(PROVIDERS), help: "The service that knows the country of an address. It sees the addresses of your visitors." },
		{ key: "uploads", type: "switch", label: "On uploads", default: true },
		{ key: "relay", type: "switch", label: "On relay events", default: false },
		{ key: "registrations", type: "switch", label: "On registrations", default: false },
	],
	hooks: {
		"upload.before": check("uploads"),
		"event.before": check("relay"),
		"register.before": check("registrations"),
	},
};
