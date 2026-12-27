// An example to start from. Copy it under another name (a file with a name of
// your own is never touched by an update), change it, and add it
// in Settings > Plugins. It does nothing until you enable it there.
//
// This one refuses uploads at night, and writes a line in the log for every
// file that was stored.

/** @type {import("./plugin").Plugin} */
export default {
	// What Settings shows.
	name: "Example: closed at night",
	description: "Refuses uploads between two hours of the day, and logs every file that is stored.",
	// Seen when it is opened: what it does, for whoever has to decide whether to use it.
	about: [
		"Uploads are refused between the two hours you choose, by the clock of the server. People with an address here can be left out of it.",
		"It is here as an example to write your own. Copy it under another name before you change it.",
	],
	version: "1.0.0",
	author: "you",

	// What it asks the server for: "network" (ctx.fetch), "users" (ctx.users),
	// "nostr" (ctx.nostr), "storage" (ctx.storage). Using one that is not listed fails.
	permissions: ["users"],

	// Its own settings. They appear in Settings > Plugins, can differ per domain,
	// and arrive in ctx.settings with their defaults filled in.
	// Types: text, number, switch, choice, list, secret.
	settings: [
		{ key: "from", type: "number", label: "Closed from (hour)", default: 2, min: 0, max: 23 },
		{ key: "to", type: "number", label: "Until (hour)", default: 6, min: 0, max: 23, help: "Hours of the server's clock." },
		{ key: "members", type: "switch", label: "People with an address can always upload", default: true },
		{ key: "shout", type: "switch", label: "Log every upload", default: true },
	],

	hooks: {
		// A "before" hook decides. Return true (or nothing) to let it pass, or a
		// sentence to refuse: the sentence is what the uploader gets to read.
		"upload.before": async (file, ctx) => {
			const { from, to, members } = ctx.settings;
			const hour = new Date().getHours();
			const closed = from <= to ? hour >= from && hour < to : hour >= from || hour < to;
			if (!closed) return true;

			// Asking the server: who is this key here?
			if (members && (await ctx.users.get(file.pubkey)).registered) return true;
			return `uploads are closed from ${from}:00 to ${to}:00, come back later`;
		},

		// An "after" hook is told once it happened. It runs in the background:
		// nobody waits for it and what it returns is ignored.
		"upload.after": (file, ctx) => {
			if (ctx.settings.shout) ctx.log.info(`${file.filename} (${file.mime}, ${file.size} bytes) uploaded to ${ctx.domain}`);
		},
	},
};
