/** Which notes stay out of the public pages (the relay feed, the home, the search). They are still on the relay. */

interface NoteRow { content?: unknown; tags?: unknown }

const HASHTAG = /#([\p{L}\p{N}_]+)/gu;

const cleanTag = (tag: unknown): string => String(tag ?? "").trim().replace(/^#/, "").toLowerCase();

const tagsOf = (tags: unknown): unknown[][] => {
	if (Array.isArray(tags)) return tags;
	try {
		const parsed = JSON.parse(String(tags || "[]"));
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
};

/**
 * @param hiddenTags - Hashtags, with or without the #, in any case.
 * @param hideSensitive - Also the notes their author marked with a content warning (NIP-36).
 * @returns Whether a note can be shown: its hashtags are read from its t tags and its text.
 */
const createNoteFilter = (hiddenTags: unknown, hideSensitive: boolean): (note: NoteRow) => boolean => {
	const hidden = new Set((Array.isArray(hiddenTags) ? hiddenTags : []).map(cleanTag).filter(Boolean));
	if (hidden.size == 0 && !hideSensitive) return () => true;
	return note => {
		for (const tag of tagsOf(note.tags)) {
			if (hideSensitive && tag[0] == "content-warning") return false;
			if (tag[0] == "t" && hidden.has(cleanTag(tag[1]))) return false;
		}
		if (hidden.size == 0) return true;
		for (const match of String(note.content ?? "").matchAll(HASHTAG)) if (hidden.has(match[1].toLowerCase())) return false;
		return true;
	};
};

export { createNoteFilter };
