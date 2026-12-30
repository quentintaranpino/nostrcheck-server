import { describe, expect, test } from "vitest";

import { NoteOf, buildThread, getParentId, getRootId } from "../src/lib/nostr/thread.js";
import { shortNote } from "../src/lib/frontend/notetext.js";

const id = (n: number): string => String(n).padStart(64, "0");
const note = (n: number, tags: string[][] = [], kind = 1): NoteOf => ({ id: id(n), pubkey: id(900 + n), kind, created_at: 1000 + n, tags, content: `note ${n}` });
const answer = (n: number, root: number, parent = root): NoteOf => note(n, [["e", id(root), "", "root"], ...(parent == root ? [] : [["e", id(parent), "", "reply"]])]);
const ids = (rows: (NoteOf | null)[]): (number | null)[] => rows.map(row => row && Number(row.id));

describe("the conversation of a note", () => {
	const all = [note(1), answer(2, 1), answer(3, 1, 2), answer(4, 1, 3), answer(5, 1, 3), answer(6, 1, 5), answer(7, 1)];

	test("what it answers goes up to the first note and what answers it goes down", () => {
		const thread = buildThread(all[2], all);
		expect(ids(thread.up)).toEqual([1, 2]);
		expect(thread.down.map(row => [Number(row.note.id), row.depth])).toEqual([[4, 0], [5, 0], [6, 1]]);
		const down = buildThread(all[0], all).down;
		expect(down.map(row => Number(row.note.id))).toEqual([2, 3, 4, 5, 6, 7]);
		// 3 has 4 and 5 under it, so its line goes by 4 and turns into 5.
		expect(down.map(row => [row.depth, row.rails, row.opens])).toEqual([[0, [], true], [1, [], true], [2, [1], false], [2, [], true], [3, [], false], [0, [], false]]);
	});

	test("a note nobody has leaves its place", () => {
		expect(ids(buildThread(all[3], [all[0], all[1]]).up)).toEqual([1, null]);
		expect(ids(buildThread(all[3], []).up)).toEqual([null]);
	});

	test("old tags without marks, mentions and comments", () => {
		const old = note(8, [["e", id(1)], ["e", id(2)]]);
		expect([getRootId(old), getParentId(old)]).toEqual([id(1), id(2)]);
		expect(getParentId(note(9, [["e", id(1), "", "mention"], ["e", "bad"]]))).toBe("");
		const comment = note(10, [["E", id(1)], ["e", id(2)]], 1111);
		expect([getRootId(comment), getParentId(comment)]).toEqual([id(1), id(2)]);
	});

	test("two notes that answer each other don't go round forever", () => {
		const [a, b] = [answer(11, 12), answer(12, 11)];
		expect(ids(buildThread(a, [a, b]).up)).toEqual([12]);
		expect(buildThread(a, [a, b]).down).toEqual([]);
	});
});

test("a note in a few lines", () => {
	expect(shortNote("Look https://a.com/x.jpg and https://www.site.org/long/path https://a.com/v.mp4")).toEqual({ text: "Look and site.org/…", media: "1 picture, 1 video" });
});
