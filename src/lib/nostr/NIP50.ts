// https://github.com/nostr-protocol/nips/blob/master/50.md

/** What a NIP-50 search asks for: a text, a language or both. */
interface Search { text: string; language: string }

/** The words of a search. The last one may be half written. */
interface SearchWords { words: string[]; partial: boolean }

// The kinds people write text in: the ones whose words are kept.
const WORD_KINDS = new Set([0, 1, 11, 20, 21, 22, 1111, 9802, 30023, 30402, 30818]);
const WORD_MAX_LENGTH = 40;
const EVENT_MAX_WORDS = 2000;
const PARTIAL_MIN_LENGTH = 2;
// Written without spaces: every two letters are a word.
const UNSPACED = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}\p{scx=Thai}]/u;
const LETTER = "[\\p{L}\\p{N}\\p{M}]";
const WORD = new RegExp(`(?:(?=${LETTER})${UNSPACED.source})+|(?:(?!${UNSPACED.source})${LETTER})+`, "gu");
const PROFILE_FIELDS = ["name", "display_name", "displayName", "nip05", "about"];
const TITLE_TAGS = ["title", "summary"];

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

// Case and accents out: "Año" and "ano" are the same word.
const foldText = (text: string): string => text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").normalize("NFKC").toLowerCase();

const getWords = (text: string): string[] => {
	const words = new Set<string>();
	for (const [word] of foldText(text).matchAll(WORD)) {
		if (words.size >= EVENT_MAX_WORDS) break;
		if (UNSPACED.test(word)) {
			// Each letter with the next one, and the last alone, so one letter can be found too.
			const letters = Array.from(word);
			letters.forEach((letter, i) => words.add(letter + (letters[i + 1] ?? "")));
		} else if (word.length > 1 && word.length <= WORD_MAX_LENGTH) {
			words.add(word);
		}
	}
	return Array.from(words);
};

const isWordKind = (kind: number): boolean => WORD_KINDS.has(kind);

/**
 * The words an event is found by: its text, its title and, of a profile, its names and
 * description. Of a link only the site counts.
 */
const getEventWords = (event: { kind: number, content: string, tags: string[][] }): string[] => {
	let text = event.content;
	if (event.kind == 0) {
		try {
			const profile = JSON.parse(event.content);
			text = PROFILE_FIELDS.map(field => profile?.[field]).filter(value => typeof value == "string").join(" ");
		} catch {
			return [];
		}
	}
	for (const tag of event.tags) if (TITLE_TAGS.includes(tag[0]) && typeof tag[1] == "string") text += ` ${tag[1]}`;
	return getWords(text.replace(/https?:\/\/([^/\s?#]+)\S*/gi, " $1 ").replace(/nostr:\w+/gi, " "));
};

/**
 * The words of a search. Null when it has to be looked for letter by letter: a link, a key
 * or something without words.
 */
const getSearchWords = (text: string): SearchWords | null => {
	if (/:\/\/|nostr:/i.test(text)) return null;
	const runs = foldText(text).match(WORD) ?? [];
	if (runs.length == 0 || runs.some(run => run.length > WORD_MAX_LENGTH && !UNSPACED.test(run))) return null;
	const words = getWords(text);
	if (words.length == 0) return null;
	const last = runs[runs.length - 1];
	const unspaced = UNSPACED.test(last);
	// The lone last letter of a run is only of use when it is all there is.
	if (unspaced && Array.from(last).length > 1) words.splice(words.indexOf(Array.from(last).pop() as string), 1);
	return { words, partial: words[words.length - 1] == last && last.length >= (unspaced ? 1 : PARTIAL_MIN_LENGTH) && (!unspaced || Array.from(last).length == 1) };
};

/** Whether an event has every word of a search. */
const hasSearchWords = (search: SearchWords, event: { kind: number, content: string, tags: string[][] }): boolean => {
	const found = new Set(getEventWords(event));
	return search.words.every((word, i) => found.has(word) || (search.partial && i == search.words.length - 1 && Array.from(found).some(other => other.startsWith(word))));
};

const isInLanguage = (search: Search, metadata?: { [key: string]: unknown } | null): boolean => {
	if (search.language == "") return true;
	const found = metadata?.language;
	return (Array.isArray(found) ? found : [found]).some(value => typeof value == "string" && value.toLowerCase() == search.language);
};

/** How far into the content the text is, the earlier the better. -1 when the event is not what was asked for. */
const searchScore = (search: Search, content: string, metadata?: { [key: string]: unknown } | null): number => {
	if (!isInLanguage(search, metadata)) return -1;
	return search.text == "" ? 0 : content.toLowerCase().indexOf(search.text);
};

/** Where the text is, written the same or not, among the events that have its words: the ones with the whole phrase go first. */
const phraseScore = (search: Search, content: string): number => {
	const position = foldText(content).indexOf(foldText(search.text));
	return position < 0 ? Number.MAX_SAFE_INTEGER : position;
};

/** Whether an event that has just arrived is one a search would find. */
const matchesSearch = (search: Search, event: { kind: number, content: string, tags: string[][], metadata?: { [key: string]: unknown } | null }): boolean => {
	const words = isWordKind(event.kind) ? getSearchWords(search.text) : null;
	return words == null ? searchScore(search, event.content, event.metadata) >= 0 : isInLanguage(search, event.metadata) && hasSearchWords(words, event);
};

export type { Search, SearchWords };
export { parseSearch, searchScore, phraseScore, matchesSearch, isInLanguage, isWordKind, getEventWords, getSearchWords };
