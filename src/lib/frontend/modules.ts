/**
 * Name and purpose of each module, for people: the settings and the
 * documentation page. A module not listed keeps its name and its stored
 * description.
 */
const moduleWords: { [name: string]: [string, string] } = {
	nostraddress: ["Nostr addresses", "Names like you@domain (NIP-05). Registration needs them."],
	media: ["Files", "Uploads, gallery and moderation."],
	lightning: ["Lightning redirects", "Payments to an address here go to the user's wallet."],
	verify: ["Verify", "Checks the signature of a note."],
	register: ["Registration", "New people can get an address."],
	domains: ["Domains", "The domains and who is on each."],
	admin: ["Administration", "Dashboard and settings."],
	frontend: ["Website", "Every page, also these settings."],
	payments: ["Payments", "Prices, invoices and balances."],
	plugins: ["Plugins", "Your own checks on uploads, relay events and registrations."],
	relay: ["Relay", "Your own Nostr relay."],
	security: ["Security", "Bans, IP addresses and limits."],
	logger: ["Logs", "The log of the server."],
};

export { moduleWords };
