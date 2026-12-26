/**
 * Name and purpose of each module, for people: the settings and the
 * documentation page. A module not listed keeps its name and its stored
 * description.
 */
const moduleWords: { [name: string]: [string, string] } = {
	nostraddress: ["Nostr addresses", "Answers which public key is behind name@domain (NIP-05)."],
	media: ["Files", "Uploads, downloads, galleries and moderation, over Blossom and NIP-96."],
	lightning: ["Lightning redirects", "Lightning addresses of this server that forward to a user's own."],
	verify: ["Verify", "Checks the signature and the timestamp of a note."],
	register: ["Registration", "Lets people get a name on the domains of this server."],
	domains: ["Domains", "The list of domains and the names registered on each."],
	admin: ["Administration", "The dashboard and the settings. Off: neither can read or save anything."],
	frontend: ["Website", "Every page of the site, this one included."],
	payments: ["Payments", "Invoices, balances and prices, in satoshis."],
	plugins: ["Plugins", "Extra checks the server runs on uploads and registrations."],
	relay: ["Relay", "The Nostr relay of this server."],
	security: ["Security", "Bans, the record of IP addresses and the request limits."],
	logger: ["Logs", "The log of the server."],
};

export { moduleWords };
