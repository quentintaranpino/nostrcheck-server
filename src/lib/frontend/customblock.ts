// The block of the home page the admin writes (Settings > Appearance): markdown, and how it goes.
// The page and the preview of the settings draw it with this same code.

import type MarkdownIt from "markdown-it";

const BLOCK_LAYOUTS = ["one", "center", "right", "left", "columns"] as const;
type BlockLayout = typeof BLOCK_LAYOUTS[number];

// What it says until the admin writes something else.
const DEFAULT_BLOCK = `## What is Nostr?

Nostr is an open social network that nobody owns. You don't open an account with a company, you create a key, and with it you sign what you write. The same key works in every Nostr app, so you can change apps and keep your name, your notes and the people you follow.

This site gives you what a Nostr app needs, a name people can find, a place for your files and a relay that keeps your notes.

It runs on [nostrcheck-server](https://github.com/quentintaranpino/nostrcheck-server), free software that anyone can install. If it is useful to you, you can send some sats to its author at [quentin@nostrcheck.me](lightning:quentin@nostrcheck.me).`;

// How it is read, the same on the page and in the preview of the settings.
const MARKDOWN = { html: true, breaks: true, linkify: true, typographer: true };

type Token = ReturnType<MarkdownIt["parse"]>[number];

// The paragraphs, titles and lists, each with all it has inside.
const partsOf = (tokens: Token[]): Token[][] => {
	const parts: Token[][] = [];
	let depth = 0;
	for (const token of tokens) {
		if (depth == 0) parts.push([]);
		parts[parts.length - 1].push(token);
		depth += token.nesting;
	}
	return parts;
};

// A paragraph with nothing but pictures.
const isPicture = (part: Token[]): boolean => {
	const inside = part[0].type == "paragraph_open" ? part[1]?.children ?? [] : [];
	return inside.some(token => token.type == "image") && inside.every(token => ["image", "softbreak", "hardbreak", "link_open", "link_close"].includes(token.type) || token.content.trim() == "");
};

/**
 * The block as HTML.
 * @param md - A MarkdownIt made with MARKDOWN.
 * @param layout - right, left: the pictures on that side of the text. columns: one for each title of
 * the first level there are several of. Without pictures or titles it goes in one column.
 */
const blockHtml = (md: MarkdownIt, text: string, layout: string): string => {
	const parts = partsOf(md.parse(text, {}));
	const html = (some: Token[][]): string => md.renderer.render(some.flat(), md.options, {});
	const wrap = (name: string, inside: string): string => `<div class="nc-block" data-layout="${name}">${inside}</div>`;

	if (layout == "right" || layout == "left") {
		const pictures = parts.filter(isPicture);
		if (pictures.length > 0 && pictures.length < parts.length) return wrap(layout, `<div>${html(parts.filter(part => !isPicture(part)))}</div><div>${html(pictures)}</div>`);
	}
	if (layout == "columns") {
		const level = ["h1", "h2", "h3", "h4"].find(tag => parts.filter(part => part[0].tag == tag).length > 1);
		if (level) {
			const first = parts.findIndex(part => part[0].tag == level);
			const columns: Token[][][] = [];
			for (const part of parts.slice(first)) {
				if (part[0].tag == level) columns.push([]);
				columns[columns.length - 1].push(part);
			}
			return wrap("columns", `${html(parts.slice(0, first))}<div class="nc-block-columns">${columns.map(column => `<div>${html(column)}</div>`).join("")}</div>`);
		}
	}
	return wrap(layout == "center" ? "center" : "one", html(parts));
};

export { BLOCK_LAYOUTS, DEFAULT_BLOCK, MARKDOWN, blockHtml };
export type { BlockLayout };
