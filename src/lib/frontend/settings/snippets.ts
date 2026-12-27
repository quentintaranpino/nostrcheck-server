// The words in brackets of the page texts. Only these are replaced: the texts are
// public, and the config also holds what nobody should read.
interface Snippet {
	// Where its value is in the config.
	path: string;
	label: string;
	// Used when that one is empty.
	or?: string;
}

const SNIPPETS: Snippet[] = [
	{ path: "server.host", label: "The domain" },
	{ path: "appearance.siteName", label: "The site name, or the domain without one", or: "server.host" },
	{ path: "media.maxMBfilesize", label: "The largest file, in MB" },
];

/**
 * What each snippet becomes.
 * @param read - Reads a setting by its dotted path.
 * @returns The values by path. The ones that have none are left out.
 */
const snippetValues = (read: (path: string) => unknown): { [path: string]: string } => {
	const values: { [path: string]: string } = {};
	for (const snippet of SNIPPETS) {
		const value = read(snippet.path) || (snippet.or ? read(snippet.or) : "");
		if (value != null && value !== "") values[snippet.path] = String(value);
	}
	return values;
};

/**
 * Puts the values in a text. Any other word in brackets stays as it is.
 * @param text - The text, with its snippets.
 * @param values - What each one becomes.
 */
const fillSnippets = (text: string, values: { [path: string]: string }): string => {
	return text.replace(/{([^{}]+)}/g, (match, path) => Object.hasOwn(values, path) ? values[path] : match);
};

const unknownSnippets = (text: string): string[] => {
	return [...new Set(text.match(/{[^{}]+}/g) || [])].filter(match => !SNIPPETS.some(snippet => `{${snippet.path}}` == match));
};

export { SNIPPETS, snippetValues, fillSnippets, unknownSnippets };
