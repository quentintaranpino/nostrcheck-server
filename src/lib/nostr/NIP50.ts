// https://github.com/nostr-protocol/nips/blob/master/50.md

/** What a NIP-50 search asks for: a text, a language or both. */
interface Search { text: string; language: string }

// The extensions of NIP-50. Only the language is supported, and the rest are left out of the
// text. Anything else with a colon (a URL, nostr:npub1…) is text.
const EXTENSIONS = /(^|\s)(include|domain|language|sentiment|nsfw):(\S+)/g;

/** Null when nothing is left to search for. */
const parseSearch = (search: unknown): Search | null => {
	if (typeof search != "string") return null;
	let language = "";
	const text = search.toLowerCase().replace(EXTENSIONS, (_all, _space, key, value) => {
		if (key == "language") language = value;
		return "";
	}).trim();
	return text != "" || language != "" ? { text, language } : null;
};

/** How far into the content the text is, the earlier the better. -1 when the event is not what was asked for. */
const searchScore = (search: Search, content: string, metadata?: { [key: string]: unknown } | null): number => {
	if (search.language != "") {
		const found = metadata?.language;
		if (!(Array.isArray(found) ? found : [found]).some(value => typeof value == "string" && value.toLowerCase() == search.language)) return -1;
	}
	return search.text == "" ? 0 : content.toLowerCase().indexOf(search.text);
};

export type { Search };
export { parseSearch, searchScore };
