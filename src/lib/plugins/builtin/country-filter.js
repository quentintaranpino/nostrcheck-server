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
	const pass = (note) => ({ allow: true, note });
	if (!ctx.settings[setting]) return pass("It doesn't apply here, so nothing is checked");
	const countries = ctx.settings.countries.map(code => code.toUpperCase());
	if (countries.length == 0) return pass("The list of countries is empty, so nobody is refused");

	// Chosen by who tests it in the settings.
	const chosen = ctx.dryRun ? String(data.country || "").toUpperCase() : "";
	if (!chosen && (!data.ip || LOCAL.test(data.ip))) return pass("An address of your own network has no country, so it always passes");

	const country = chosen || await countryOf(data.ip, ctx);
	const listed = countries.includes(country);
	const only = ctx.settings.mode == "allow";
	const note = `${country} is ${listed ? "" : "not "}on the list. The countries on it ${only ? "are the only ones accepted" : "are refused"}`;
	return listed == only ? pass(note) : { allow: false, reason: "not available from your country", note };
};

export default {
	name: "Country filter",
	description: "Refuses people by their country, or only accepts some.",
	about: [
		"It looks at the address each person connects from, finds out its country and compares it with your list. You choose whether the countries on the list are refused or are the only ones accepted.",
		"The country comes from an outside service, which gets to see the addresses of your visitors. It is asked once a day for each address. Those services limit how many they answer, so on a busy server some checks can fail. What happens then is under Advanced.",
		"Somebody with a VPN shows the country of the VPN.",
	],
	version: "2.0.0",
	author: "nostrcheck",
	permissions: ["network", "storage"],
	order: 10,
	testWith: ["country"],
	settings: [
		{ key: "mode", type: "choice", label: "Countries in the list", default: "block", options: [{ value: "block", label: "Are refused" }, { value: "allow", label: "Are the only ones accepted" }] },
		{ key: "countries", type: "list", label: "Countries", placeholder: "US, DE, ES", help: "Two-letter codes, separated by commas. Empty: nobody is refused." },
		{ key: "provider", type: "choice", label: "Asks", default: "ipapi.co", options: Object.keys(PROVIDERS), help: "The service that knows the country of an address. It sees the addresses of your visitors." },
		{ key: "uploads", type: "switch", label: "Uploads", default: true },
		{ key: "relay", type: "switch", label: "Relay events", default: false },
		{ key: "registrations", type: "switch", label: "Registrations", default: false },
	],
	hooks: {
		"upload.before": check("uploads"),
		"event.before": check("relay"),
		"register.before": check("registrations"),
	},
};
