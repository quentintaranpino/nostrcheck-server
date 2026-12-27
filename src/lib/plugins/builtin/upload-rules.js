// Who can upload what: file types and sizes for people without an address on
// the server, and how old an address has to be.

const DAY = 86400;

// "image" is every image, "video/mp4" only that one.
const typeListed = (mime, types) => types.some(type => {
	const wanted = type.toLowerCase();
	return wanted.includes("/") ? mime == wanted : mime.startsWith(`${wanted}/`);
});

export default {
	name: "Upload rules",
	description: "File types and sizes for people without an address here, and a wait for new ones.",
	about: [
		"People with an address on this server keep uploading as always. For the rest you choose which types of file they can send and how big.",
		"New addresses can also be made to wait some days before their first upload, which puts off whoever registers only to fill your disk.",
		"The limits of the server in Files are always there. These rules can only be stricter.",
	],
	version: "1.0.0",
	author: "nostrcheck",
	permissions: ["users"],
	order: 40,
	testWith: ["who", "file"],
	settings: [
		{ key: "guestTypes", type: "list", label: "Without an address: file types", placeholder: "image, audio, video/mp4", help: "What they can upload. A family (image) or an exact type (video/mp4). Empty: any." },
		{ key: "guestMaxMB", type: "number", label: "Without an address: largest file (MB)", default: 0, help: "0: the server's limit." },
		{ key: "minAgeDays", type: "number", label: "Days with an address before uploading", default: 0, help: "For people who registered here. 0: at once." },
	],
	hooks: {
		"upload.before": async (file, ctx) => {
			const { guestTypes, guestMaxMB, minAgeDays } = ctx.settings;
			const user = await ctx.users.get(file.pubkey);

			if (!user.registered) {
				const mime = String(file.mime || "").toLowerCase();
				if (guestTypes.length > 0 && !typeListed(mime, guestTypes)) return `without an address on ${ctx.domain} only these can be uploaded: ${guestTypes.join(", ")}`;
				if (guestMaxMB > 0 && file.size > guestMaxMB * 1024 * 1024) return `without an address on ${ctx.domain} files can be up to ${guestMaxMB} MB`;
				return true;
			}

			const days = (Date.now() / 1000 - user.since) / DAY;
			if (minAgeDays > 0 && days < minAgeDays) return `your address has to be ${minAgeDays} days old to upload, ${Math.ceil(minAgeDays - days)} to go`;
			return true;
		},
	},
};
