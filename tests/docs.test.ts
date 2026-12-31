import fs from "fs";
import { describe, expect, test } from "vitest";
import { GUIDES, getGuide, guideHtml, ownGuide } from "../src/lib/frontend/docs.js";
import { SECTIONS, SETTINGS } from "../src/lib/frontend/settings/docs.js";

const names = GUIDES.flatMap(group => group.pages).map(page => page.name);

// Every id a page has.
const idsOf = async (name: string): Promise<string[]> => [...(await getGuide(name))!.html.matchAll(/ id="([^"]+)"/g)].map(found => found[1]);

describe("the documentation inside the server", () => {
	test("every file has its page", () => {
		const files = fs.readdirSync("docs").filter(file => file.endsWith(".md") && file != "README.md").map(file => file.slice(0, -3));
		expect(files.sort()).toEqual([...names].sort());
	});

	test("every link goes to a page and a chapter that exist, from the texts and from the settings", async () => {
		const index = guideHtml(fs.readFileSync("docs/README.md", "utf8")).html;
		const pages = await Promise.all(names.map(async name => ({ name, html: (await getGuide(name))!.html })));
		const links = [...pages, { name: "", html: index }].flatMap(page => [...page.html.matchAll(/ href="([^"]+)"/g)]
			.map(found => found[1].startsWith("#") ? `/documentation/${page.name}${found[1]}` : found[1]))
			.concat([...Object.values(SECTIONS), ...Object.values(SETTINGS)].map(page => `/documentation/${page}`));
		for (const link of links.filter(link => !/^https?:/.test(link))) {
			const [, name, id] = /^\/documentation\/([\w-]+)(?:#(.+))?$/.exec(link) || [];
			expect(names, link).toContain(name);
			if (id) expect(await idsOf(name), link).toContain(id);
		}
		for (const link of links.filter(link => link.includes("nostrcheck-server/blob/main/"))) {
			expect(fs.existsSync(link.split("/blob/main/")[1].split("#")[0]), link).toBe(true);
		}
	});

	test("only the page about this server takes its domain", async () => {
		const page = (await getGuide("names"))!, api = (await getGuide("api"))!;
		expect(ownGuide(page, "nostr.test").html).toContain("maria@nostr.test");
		expect(ownGuide(page, "nostr.test").html).not.toContain("example.com");
		expect(ownGuide(page, "<b>").html).toBe(page.html);
		expect(ownGuide(api, "nostr.test").html).toBe(api.html);
	});

	test("an unknown page, or a path, is nothing", async () => {
		expect(await getGuide("nope")).toBe(null);
		expect(await getGuide("../readme")).toBe(null);
	});

	test("no HTML of a text gets through, and a repeated chapter has its own address", () => {
		const { html, parts } = guideHtml("## Files\n\n<b>x</b>\n\n## Files");
		expect(html).toContain("&lt;b&gt;");
		expect(parts.map(part => part.id)).toEqual(["files", "files-1"]);
	});
});
