// What the relay takes: which kinds, which words, how many mentions.

// Kinds whose content is text somebody reads. The rest is data, or encrypted.
const TEXT = new Set([0, 1, 11, 42, 1111, 1311, 9802, 30023, 30024]);

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// One expression for the whole list, made again only when the list changes.
let compiled = { from: "", test: null };
const wordsTest = (words) => {
	const from = words.join("\n");
	if (compiled.from != from) {
		const pattern = words.map(word => escape(word.toLowerCase())).join("|");
		// Whole words: "ass" doesn't refuse "class".
		compiled = { from, test: new RegExp(`(?<![\\p{L}\\p{N}])(?:${pattern})(?![\\p{L}\\p{N}])`, "iu") };
	}
	return compiled.test;
};

const count = (event, name) => event.tags.filter(tag => tag[0] == name).length;

export default {
	name: "Note filter",
	description: "Chooses which notes the relay takes, by kind, words, mentions or hashtags.",
	about: [
		"Every event that reaches the relay goes through these rules before it is stored. Whoever sent one that is refused reads why in their app.",
		"Words are looked for whole, so refusing one doesn't refuse longer words that contain it. They are only looked for in what people read, such as notes and profiles, never in encrypted messages.",
		"It doesn't touch what is already stored.",
	],
	version: "1.0.0",
	author: "nostrcheck",
	order: 5,
	testWith: ["note"],
	settings: [
		{ key: "kindsMode", type: "choice", label: "Kinds", default: "any", options: [{ value: "any", label: "Any" }, { value: "only", label: "Only the ones in the list" }, { value: "except", label: "All but the ones in the list" }] },
		{ key: "kinds", type: "list", label: "List of kinds", placeholder: "0, 1, 3, 7", help: "Numbers, separated by commas." },
		{ key: "words", type: "list", label: "Words not accepted", placeholder: "casino, airdrop", help: "Words or phrases, separated by commas. Whole words, capitals don't matter." },
		{ key: "maxMentions", type: "number", label: "Most people mentioned", default: 0, help: "In one note. 0: no limit." },
		{ key: "maxHashtags", type: "number", label: "Most hashtags", default: 0, help: "In one note. 0: no limit." },
	],
	hooks: {
		"event.before": ({ event }, ctx) => {
			const { kindsMode, kinds, words, maxMentions, maxHashtags } = ctx.settings;

			if (kindsMode != "any" && kinds.length > 0 && kinds.includes(String(event.kind)) != (kindsMode == "only")) return `this relay doesn't take events of kind ${event.kind}`;
			if (!TEXT.has(event.kind)) return true;

			if (words.length > 0 && wordsTest(words).test(event.content)) return "this relay doesn't take notes with some of those words";
			if (maxMentions > 0 && count(event, "p") > maxMentions) return `this relay takes notes that mention up to ${maxMentions} people`;
			if (maxHashtags > 0 && count(event, "t") > maxHashtags) return `this relay takes notes with up to ${maxHashtags} hashtags`;
			return true;
		},
	},
};
