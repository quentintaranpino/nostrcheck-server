import MarkdownIt from "markdown-it";
import { describe, expect, test } from "vitest";

import { DEFAULT_BLOCK, MARKDOWN, blockHtml } from "../src/lib/frontend/customblock.js";

const html = (text: string, layout: string): string => blockHtml(new MarkdownIt(MARKDOWN), text, layout).replace(/\n/g, "");
const PICTURE = "![a cat](https://a.com/cat.jpg)";

describe("the custom block of the home page", () => {
	test("its pictures go to one side of the text", () => {
		expect(html(`## Hi\n\n${PICTURE}\n\nText with ${PICTURE} inside`, "right")).toBe('<div class="nc-block" data-layout="right"><div><h2>Hi</h2><p>Text with <img src="https://a.com/cat.jpg" alt="a cat"> inside</p></div><div><p><img src="https://a.com/cat.jpg" alt="a cat"></p></div></div>');
	});

	test("a column for each title, and what comes before over them", () => {
		expect(html("# Top\n\nfirst\n\n## A\n\none\n\n## B\n\n- x\n- y", "columns")).toBe('<div class="nc-block" data-layout="columns"><h1>Top</h1><p>first</p><div class="nc-block-columns"><div><h2>A</h2><p>one</p></div><div><h2>B</h2><ul><li>x</li><li>y</li></ul></div></div></div>');
	});

	test("without pictures or titles, or with something else, it goes in one column", () => {
		for (const layout of ["one", "right", "left", "columns", "nope"]) expect(html("only text", layout), layout).toBe('<div class="nc-block" data-layout="one"><p>only text</p></div>');
		expect(html(PICTURE, "left")).toContain('data-layout="one"');
	});

	test("the one it comes with has its links", () => {
		expect(html(DEFAULT_BLOCK, "one")).toContain('href="lightning:quentin@nostrcheck.me"');
	});
});
