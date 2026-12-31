// The documentation of the software: the files of docs/, shown at /documentation/<name>.
import fs from "fs";
import MarkdownIt from "markdown-it";

const FOLDER = "./docs/";
const BLOB = "https://github.com/quentintaranpino/nostrcheck-server/blob/main/";

// own: it tells about this server, so it shows its domain and search engines can have it.
interface Guide { name: string; label: string; own?: boolean }
interface GuidePage extends Guide { html: string; parts: { id: string; label: string }[] }

const GUIDES: { label: string; pages: Guide[] }[] = [
	{ label: "Running a server", pages: [
		{ name: "getting-started", label: "Getting started" },
		{ name: "reverse-proxy", label: "Reverse proxy" },
		{ name: "updating", label: "Updating" },
		{ name: "backups", label: "Backups" },
		{ name: "configuration", label: "Configuration" },
	] },
	{ label: "What it does", pages: [
		{ name: "your-site", label: "Your site" },
		{ name: "dashboard", label: "Dashboard" },
		{ name: "registration", label: "Registration" },
		{ name: "file-hosting", label: "File hosting" },
		{ name: "relay", label: "Relay" },
		{ name: "payments", label: "Payments" },
		{ name: "moderation", label: "Moderation" },
		{ name: "notifications", label: "Notifications" },
		{ name: "multi-tenancy", label: "Several domains" },
		{ name: "plugins", label: "Plugins" },
	] },
	{ label: "Building on it", pages: [
		{ name: "names", label: "Names from your app", own: true },
		{ name: "api", label: "API" },
	] },
];

const md = new MarkdownIt({ html: false, linkify: true, typographer: false });

// As GitHub makes them, so a link to a chapter works in both places.
const headingId = (text: string): string => text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");

// The files link to each other by name, and to the rest of the repository.
const linkTo = (href: string): string => {
	const [, name, anchor] = /^([\w-]+)\.md(#.*)?$/.exec(href) || [];
	if (name) return `/documentation${name == "README" ? "" : `/${name}`}${anchor || ""}`;
	return href.startsWith("../") ? BLOB + href.slice(3) : href;
};

/** A text of docs/ as HTML, with its chapters. */
const guideHtml = (text: string): { html: string; parts: { id: string; label: string }[] } => {
	const parts: { id: string; label: string }[] = [];
	const used = new Map<string, number>();
	const tokens = md.parse(text, {});
	tokens.forEach((token, at) => {
		if (token.type == "heading_open") {
			const label = (tokens[at + 1].children || []).map(child => child.content).join("");
			const id = headingId(label), times = used.get(id) || 0;
			used.set(id, times + 1);
			token.attrSet("id", times > 0 ? `${id}-${times}` : id);
			if (token.tag == "h2") parts.push({ id: String(token.attrGet("id")), label });
		}
		for (const child of token.children || []) {
			if (child.type != "link_open") continue;
			const href = linkTo(String(child.attrGet("href")));
			child.attrSet("href", href);
			if (/^https?:/.test(href)) { child.attrSet("target", "_blank"); child.attrSet("rel", "noopener"); }
		}
	});
	return { html: md.renderer.render(tokens, md.options, {}), parts };
};

// They only change with an update, and that starts the server again.
const read = new Map<string, GuidePage>();

/**
 * A page of the documentation, ready to print.
 * @param name - As it goes in the address.
 * @returns The page, null when there is none with that name.
 */
const getGuide = async (name: string): Promise<GuidePage | null> => {
	const guide = GUIDES.flatMap(group => group.pages).find(page => page.name == name);
	if (!guide) return null;
	const known = read.get(name);
	if (known) return known;
	const page = { ...guide, ...guideHtml(await fs.promises.readFile(`${FOLDER}${name}.md`, "utf8")) };
	read.set(name, page);
	return page;
};

/** The page with the domain of the server instead of the one of the examples. */
const ownGuide = (guide: GuidePage, host: string): GuidePage => guide.own && /^[\w.:-]+$/.test(host) ? { ...guide, html: guide.html.replaceAll("example.com", host) } : guide;

export { GUIDES, getGuide, guideHtml, ownGuide };
