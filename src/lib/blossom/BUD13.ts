// https://github.com/hzrd149/blossom/blob/master/buds/13.md

import { dbMultiSelect } from "../database/core.js";
import { logger } from "../logger.js";
import { HEX64 } from "../../interfaces/nostr.js";

// Sources tried per request, http URLs and resolved hints together.
const MAX_SOURCES = 10;
// Authors (`as`) whose server list is looked up per request.
const MAX_AUTHORS = 3;

interface AuthorHint {
	pubkey: string;
	// `<sha256>.<ext>` to request from the author's servers.
	file: string;
}

type SourceList =
	| { status: "success", urls: string[], authors: AuthorHint[] }
	| { status: "error", code: number, message: string };

// BUD-13: leading and trailing ASCII whitespace is not part of a source reference.
const ASCII_SPACE = /^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g;

// BUD-10: blossom:<sha256>.<ext>[?params], lowercase hash, extension mandatory.
const BLOSSOM_URI = /^blossom:([0-9a-f]{64})\.([a-zA-Z0-9]{1,15})(?:\?(.*))?$/;

// Server hint (`xs`) to blob URLs. A bare domain is tried over https first, then http (BUD-10).
const hintUrls = (hint: string, file: string): string[] => {
	const value = hint.trim();
	const bases = /^https?:\/\//i.test(value) ? [value] : [`https://${value}`, `http://${value}`];
	const urls: string[] = [];
	for (const base of bases) {
		try {
			const url = new URL(base);
			if (url.hostname == "" || url.username != "" || url.password != "" || (url.pathname != "/" && url.pathname != "") || url.search != "" || url.hash != "") continue;
			urls.push(`${url.origin}/${file}`);
		} catch { /* not a host: skip the hint */ }
	}
	return urls;
};

/**
 * Parses the body of a BUD-13 POST /<sha256> mirror request: UTF-8 text, one source
 * per line (LF or CRLF), empty lines ignored. Each line is an absolute http(s) URL or
 * a BUD-10 `blossom:` URI, whose `xs` server hints become URLs and whose `as` authors
 * are returned for a server list lookup (resolveAuthorSources).
 *
 * @param body - The raw request body.
 * @param pathHash - The sha256 from the request path.
 * @returns The candidate URLs and author hints, or the error to answer: 400 for an
 * empty, non UTF-8 or malformed body, 409 for a blossom: URI with another hash.
 */
const parseMirrorSources = (body: unknown, pathHash: string): SourceList => {

	let text = "";
	if (Buffer.isBuffer(body)) {
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(body);
		} catch {
			return { status: "error", code: 400, message: "Body is not valid UTF-8" };
		}
	} else if (typeof body == "string") {
		// Already decoded by a text parser: invalid bytes show up as U+FFFD.
		if (body.includes("�")) return { status: "error", code: 400, message: "Body is not valid UTF-8" };
		text = body;
	}

	const lines = text.split(/\r?\n/).map(line => line.replace(ASCII_SPACE, "")).filter(line => line != "");
	if (lines.length == 0) return { status: "error", code: 400, message: "Body must list at least one source" };

	const urls: string[] = [];
	const authors: AuthorHint[] = [];

	for (const line of lines) {

		if (line.startsWith("blossom:")) {
			const match = BLOSSOM_URI.exec(line);
			if (!match) return { status: "error", code: 400, message: `Malformed blossom URI: ${line.substring(0, 100)}` };
			if (match[1] != pathHash) return { status: "error", code: 409, message: "blossom URI hash does not match the path" };

			const file = `${match[1]}.${match[2]}`;
			const params = new URLSearchParams(match[3] || "");
			const sizes = params.getAll("sz");
			if (sizes.some(sz => !/^[1-9][0-9]*$/.test(sz))) return { status: "error", code: 400, message: "Malformed sz in blossom URI" };
			const pubkeys = params.getAll("as");
			if (pubkeys.some(pk => !HEX64.test(pk))) return { status: "error", code: 400, message: "Malformed as in blossom URI" };

			for (const hint of params.getAll("xs")) urls.push(...hintUrls(hint, file));
			for (const pubkey of pubkeys) authors.push({ pubkey, file });
			continue;
		}

		let url: URL;
		try {
			url = new URL(line);
		} catch {
			return { status: "error", code: 400, message: `Unsupported source: ${line.substring(0, 100)}` };
		}
		if (url.protocol != "http:" && url.protocol != "https:") {
			return { status: "error", code: 400, message: `Unsupported source: ${line.substring(0, 100)}` };
		}
		urls.push(url.href);
	}

	return { status: "success", urls: [...new Set(urls)].slice(0, MAX_SOURCES), authors: authors.slice(0, MAX_AUTHORS) };
};

/**
 * Resolves `as` author hints through the authors' BUD-03 server lists (kind 10063)
 * stored on this server's relay. Only events the relay already has are used: no
 * other relay is asked, so an author unknown here contributes no source.
 *
 * @param authors - The author hints from parseMirrorSources.
 * @returns Blob URLs on the authors' servers, newest list first.
 */
const resolveAuthorSources = async (authors: AuthorHint[]): Promise<string[]> => {

	const urls: string[] = [];
	for (const author of authors) {
		try {
			const list = await dbMultiSelect(["event_id"], "events", "pubkey = ? AND kind = 10063 AND active = '1' ORDER BY created_at DESC", [author.pubkey], true);
			if (list.length == 0) continue;
			const servers = await dbMultiSelect(["tag_value"], "eventtags", "event_id = ? AND tag_name = 'server' ORDER BY position", [list[0].event_id], false);
			for (const server of servers.slice(0, 5)) {
				const value = String(server.tag_value || "").replace(/\/+$/, "");
				if (/^https?:\/\/[^/?#\s]+$/i.test(value)) urls.push(`${value}/${author.file}`);
			}
		} catch (error) {
			logger.error(`resolveAuthorSources - Error reading the server list of ${author.pubkey}: ${error}`);
		}
	}
	return [...new Set(urls)].slice(0, MAX_SOURCES);
};

export { parseMirrorSources, resolveAuthorSources };
