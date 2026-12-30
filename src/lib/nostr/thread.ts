// The conversation a note is in: the notes it answers and the ones that answer it.
// https://github.com/nostr-protocol/nips/blob/master/10.md
// https://github.com/nostr-protocol/nips/blob/master/22.md

import { Event } from "nostr-tools";

import { HEX64 } from "../../interfaces/nostr.js";

const MAX_DEPTH = 3;
const MAX_UP = 50;

type NoteOf = Pick<Event, "id" | "pubkey" | "kind" | "created_at" | "tags" | "content">;

interface Answer {
	note: NoteOf;
	// Each one goes after the one it answers, a step deeper.
	depth: number;
	// The levels with more answers further down: their line goes on beside this one.
	rails: number[];
	// Has answers right under it.
	opens: boolean;
}

interface Thread {
	// Oldest first. Null where there is one nobody has.
	up: (NoteOf | null)[];
	down: Answer[];
}

const linked = (event: NoteOf): string[][] => event.tags.filter(tag => tag[0] == "e" && tag[3] != "mention" && HEX64.test(tag[1] ?? ""));

/** The id of the note an event answers, "" when it answers none. */
const getParentId = (event: NoteOf): string => {
	const tags = linked(event);
	return (tags.find(tag => tag[3] == "reply") ?? tags.find(tag => tag[3] == "root") ?? tags[tags.length - 1])?.[1] ?? "";
};

/** The id of the note that started the conversation, "" when it is this one. */
const getRootId = (event: NoteOf): string => {
	const above = event.tags.find(tag => tag[0] == "E" && HEX64.test(tag[1] ?? ""));
	const tags = linked(event);
	return (above ?? tags.find(tag => tag[3] == "root") ?? tags[0])?.[1] ?? "";
};

// The lines that join each answer with its own, from the last one up.
const withRails = (rows: { note: NoteOf; depth: number }[]): Answer[] => {
	const drawn: Answer[] = [];
	let open = new Set<number>();
	for (let i = rows.length - 1; i >= 0; i--) {
		const { note, depth } = rows[i];
		drawn.unshift({ note, depth, rails: [...open].filter(level => level < depth).sort(), opens: (rows[i + 1]?.depth ?? 0) > depth });
		open = new Set([...open].filter(level => level < depth));
		if (depth > 0) open.add(depth - 1);
	}
	return drawn;
};

/**
 * Puts a conversation in order around one of its notes.
 * @param event - The note.
 * @param found - What was found of the conversation, in any order.
 */
const buildThread = (event: NoteOf, found: NoteOf[]): Thread => {
	const notes = new Map(found.map(note => [note.id, note]));
	const seen = new Set([event.id]);

	const up: (NoteOf | null)[] = [];
	let id = getParentId(event);
	while (id != "" && !seen.has(id) && up.length < MAX_UP) {
		seen.add(id);
		const note = notes.get(id);
		up.unshift(note ?? null);
		id = note ? getParentId(note) : "";
	}
	// The way up is cut, but the start of it is known.
	const root = notes.get(getRootId(event));
	if (up[0] === null && root && !seen.has(root.id)) {
		seen.add(root.id);
		up.unshift(root);
	}

	const answers = new Map<string, NoteOf[]>();
	for (const note of notes.values()) {
		const parent = getParentId(note);
		if (parent != "") answers.set(parent, [...(answers.get(parent) ?? []), note]);
	}
	const down: { note: NoteOf; depth: number }[] = [];
	const add = (parent: string, depth: number): void => {
		for (const note of (answers.get(parent) ?? []).sort((a, b) => a.created_at - b.created_at)) {
			if (seen.has(note.id)) continue;
			seen.add(note.id);
			down.push({ note, depth: Math.min(depth, MAX_DEPTH) });
			add(note.id, depth + 1);
		}
	};
	add(event.id, 0);
	return { up, down: withRails(down) };
};

export { buildThread, getParentId, getRootId };
export type { NoteOf, Thread };
