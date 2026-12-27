// Only for people whose profile shows the Nostr address they have on this server.

const HOUR = 3600;

const nip05Of = async (pubkey, ctx) => {
	const key = `nip05:${pubkey}`;
	const known = await ctx.storage.get(key);
	if (known != null) return known;
	const profile = await ctx.nostr.profile(pubkey);
	const nip05 = String(profile?.nip05 || "").trim().toLowerCase();
	// Somebody who has just set it shouldn't wait an hour.
	await ctx.storage.set(key, nip05, nip05 ? HOUR : 120);
	return nip05;
};

const check = (setting) => async (data, ctx) => {
	if (!ctx.settings[setting]) return true;
	const user = await ctx.users.get(data.pubkey);
	if (!user.registered) return "only for people with a Nostr address on this server";

	const addresses = user.addresses.map(address => `${address.name}@${address.domain}`.toLowerCase());
	if (addresses.includes(await nip05Of(data.pubkey, ctx))) return true;
	return `set ${addresses[0]} as the Nostr address (NIP-05) of your profile first`;
};

export default {
	name: "Address in use",
	description: "Only for people who show their address of this server in their Nostr profile.",
	about: [
		"Who uploads a file or writes to the relay needs an address on this server, and that address set as the NIP-05 of their Nostr profile. Whoever doesn't have it set is told which one to put.",
		"It is a way to ask for something back: your domain is seen in every profile that uses your server.",
		"The profile is asked to other relays and remembered for a while. Somebody who has just changed it can have to wait, up to an hour.",
	],
	version: "2.0.0",
	author: "nostrcheck",
	permissions: ["users", "nostr", "storage"],
	order: 20,
	timeout: 8000,
	testWith: ["who"],
	settings: [
		{ key: "uploads", type: "switch", label: "Uploads", default: true },
		{ key: "relay", type: "switch", label: "Relay events", default: false },
	],
	hooks: {
		"upload.before": check("uploads"),
		"event.before": check("relay"),
	},
};
