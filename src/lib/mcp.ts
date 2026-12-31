// https://modelcontextprotocol.io - what an AI assistant can ask this server about names. It
// only looks: registering needs the signature of the person, so it gets the link to do it.
import { nip19 } from "nostr-tools";

import { getAddressKey } from "./accounts.js";
import { getConfig, isModuleEnabled } from "./config/core.js";
import { getDomains } from "./domains.js";
import { logger } from "./logger.js";
import { normalizePubkey } from "./nostr/NIP19.js";
import { checkName, priceOf } from "./offers.js";

type Json = Record<string, unknown>;
type McpAnswer = { status: number; body?: Json };
type Tool = { title: string; description: string; inputSchema: Json; run: (args: Json, host: string) => Promise<Json> };

// Since this one there is no handshake: each request says its version, in its headers and in _meta.
const MODERN = "2026-07-28";
const LEGACY = ["2025-11-25", "2025-06-18"];
const META = "io.modelcontextprotocol/";
const CACHE = { ttlMs: 60 * 60 * 1000, cacheScope: "public" };
const MAX_TEXT = 500;

/** Something the assistant has to know and tell, not a fault of the server. */
class ToolProblem extends Error {}

const text = (description: string): Json => ({ type: "string", description, maxLength: MAX_TEXT });
const schemaOf = (properties: Json, required: string[]): Json => ({ type: "object", properties, required, additionalProperties: false });

const openDomains = async (): Promise<string[]> => Object.keys(await getDomains()).filter(domain => isModuleEnabled("register", domain));

const askedDomains = async (domain: unknown): Promise<string[]> => {
	const open = await openDomains();
	if (domain == undefined || domain == "") return open;
	const wanted = String(domain).toLowerCase().trim();
	if (!open.includes(wanted)) throw new ToolProblem(`${wanted} takes no registrations here. These do: ${open.join(", ") || "none"}`);
	return [wanted];
};

const TOOLS: Record<string, Tool> = {
	check_name: {
		title: "Check a name",
		description: "Says whether a Nostr address (name@domain) can be registered on this server and what it costs in sats, paid once. Without a domain it looks on all of them. Give the person the link to register it themselves: it needs their Nostr key.",
		inputSchema: schemaOf({ name: text("The part before the @, for example maria"), domain: text("One domain of this server. Leave it out to look on all of them") }, ["name"]),
		run: async ({ name, domain }) => {
			const wanted = String(name).toLowerCase().trim().split("@")[0];
			return { names: await Promise.all((await askedDomains(domain)).map(async on => {
				const { available, reason, price } = await checkName(wanted, on);
				return {
					address: `${wanted}@${on}`, available,
					...(available ? { price_sats: price || 0, register: `https://${on}/register?${new URLSearchParams({ name: wanted, domain: on })}` } : { reason: reason || "Somebody has it" }),
				};
			})) };
		},
	},
	list_domains: {
		title: "List the domains",
		description: "The domains where this server gives Nostr addresses, with how long a name can be, what it costs in sats, the storage that comes with it and whether it needs an invitation.",
		inputSchema: schemaOf({}, []),
		run: async () => {
			const domains = await getDomains();
			return { domains: (await openDomains()).map(domain => {
				const { minUsernameLength, maxUsernameLength, requireinvite, freeGB } = domains[domain];
				const min = Number(minUsernameLength) || 1, max = Number(maxUsernameLength) || 64;
				return { domain, name_length: { min, max }, price_sats: { shortest_name: priceOf(domain, min), longest_name: priceOf(domain, max) }, storage_gb: freeGB, needs_invitation: requireinvite == true };
			}) };
		},
	},
	look_up_address: {
		title: "Look up an address",
		description: "Whose Nostr address it is: its public key, as npub and in hex, and its profile page. Only for addresses of this server.",
		inputSchema: schemaOf({ address: text("A Nostr address of this server, for example maria@example.com") }, ["address"]),
		run: async ({ address }) => {
			const [, name, domain] = /^([a-z0-9_-]{1,64})@([a-z0-9.-]{1,253})$/.exec(String(address).toLowerCase().trim()) || [];
			if (!name) throw new ToolProblem("An address is written name@domain");
			const own = Object.keys(await getDomains());
			if (!own.includes(domain) || !isModuleEnabled("nostraddress", domain)) throw new ToolProblem(`${domain} is not of this server. Its own answer is at https://<domain>/.well-known/nostr.json?name=<name>`);
			const hex = await getAddressKey(name, domain);
			if (!hex) throw new ToolProblem(`Nobody has ${name}@${domain}`);
			return { address: `${name}@${domain}`, npub: nip19.npubEncode(hex), hex, profile: `https://${domain}/u/${encodeURIComponent(name)}` };
		},
	},
	convert_key: {
		title: "Convert a public key",
		description: "Turns a Nostr public key from npub to hex and back, and an npub, nprofile, note or nevent into what it holds. Never send a secret key (nsec): it is refused.",
		inputSchema: schemaOf({ key: text("An npub, nprofile, note, nevent, or a key in hex") }, ["key"]),
		run: async ({ key }, host) => {
			const given = String(key).trim().replace(/^nostr:/i, "");
			if (/nsec1/i.test(given)) throw new ToolProblem(`That is a secret key. Tell the person not to share it with anybody, assistants included, and to use a new one if it went out. They can convert it in their own browser at https://${host}/converter`);
			const hex = await normalizePubkey(given);
			if (hex) return { npub: nip19.npubEncode(hex), hex };
			try {
				const found = nip19.decode(given.toLowerCase());
				if (found.type == "nprofile") return { npub: nip19.npubEncode(found.data.pubkey), hex: found.data.pubkey, relays: found.data.relays || [] };
				if (found.type == "note") return { event_id: found.data };
				if (found.type == "nevent") return { event_id: found.data.id, author: found.data.author || null, relays: found.data.relays || [] };
			} catch { /* said below */ }
			throw new ToolProblem("That is not a Nostr key or link. Check that nothing is missing at the start or the end");
		},
	},
};

const listTools = (): Json[] => Object.entries(TOOLS).map(([name, { title, description, inputSchema }]) => ({
	name, title, description, inputSchema, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}));

/** What is wrong with the arguments, "" when they are fine. Every one is a short text. */
const badArguments = (schema: Json, args: Json): string => {
	const known = Object.keys(schema.properties as Json);
	for (const name of schema.required as string[]) if (args[name] == undefined || args[name] === "") return `${name} is missing`;
	for (const [name, value] of Object.entries(args)) {
		if (!known.includes(name)) return `${name} is not known here`;
		if (typeof value != "string" || value.length > MAX_TEXT) return `${name} has to be a text of up to ${MAX_TEXT} characters`;
	}
	return "";
};

const isObject = (value: unknown): value is Json => value != null && typeof value == "object" && !Array.isArray(value);

/**
 * Answers one message of the protocol, of the version without a handshake or of the ones with it.
 * @param message - The body of the request, already parsed.
 * @param header - Reads a header of the request.
 * @param host - The host it came to.
 * @returns The status and the body. A notification has no body.
 */
const answerMcp = async (message: unknown, header: (name: string) => string | undefined, host: string): Promise<McpAnswer> => {
	const id = isObject(message) && (typeof message.id == "string" || typeof message.id == "number") ? message.id : null;
	const fail = (status: number, code: number, reason: string, data?: Json): McpAnswer => ({ status, body: { jsonrpc: "2.0", id, error: { code, message: reason, ...(data ? { data } : {}) } } });

	if (!isObject(message) || message.jsonrpc != "2.0" || typeof message.method != "string") return fail(400, -32600, "It has to be one JSON-RPC 2.0 request");
	const { method } = message;
	const params = isObject(message.params) ? message.params : {};
	if (message.id === undefined) return { status: 202 };
	if (id === null) return fail(400, -32600, "The id has to be a text or a number");

	const supported = [MODERN, ...LEGACY];
	const meta = isObject(params._meta) ? params._meta : {};
	const asked = meta[`${META}protocolVersion`], sent = header("mcp-protocol-version");
	const modern = asked != undefined || sent == MODERN;
	if (modern) {
		if (asked == undefined) return fail(400, -32602, `_meta has no ${META}protocolVersion`);
		if (sent != asked) return fail(400, -32020, "MCP-Protocol-Version is missing, or it is not the version of the message");
		if (asked != MODERN) return fail(400, -32022, "That version is not supported", { supported, requested: asked });
		if (header("mcp-method") != method) return fail(400, -32020, "Mcp-Method is missing, or it is not the method of the message");
		if (method == "tools/call" && header("mcp-name") != params.name) return fail(400, -32020, "Mcp-Name is missing, or it is not the name of the message");
	} else if (sent != undefined && !LEGACY.includes(sent)) return fail(400, -32022, "That version is not supported", { supported, requested: sent });

	const serverInfo = { name: "nostrcheck-server", title: String(getConfig(host, ["appearance", "siteName"]) || host), version: String(getConfig(null, ["version"])) };
	const done = (result: Json): McpAnswer => ({ status: 200, body: { jsonrpc: "2.0", id, result: modern ? { resultType: "complete", ...result, _meta: { [`${META}serverInfo`]: serverInfo } } : result } });
	const instructions = "Nostr addresses (NIP-05) of this server. To register one, give the person the link of check_name. Never ask for a secret key.";

	switch (method) {
		case "server/discover":
			if (!modern) break;
			return done({ supportedVersions: supported, capabilities: { tools: {} }, instructions, ...CACHE });
		case "initialize":
			if (modern) break;
			return done({ protocolVersion: LEGACY.includes(String(params.protocolVersion)) ? params.protocolVersion : LEGACY[0], capabilities: { tools: {} }, serverInfo, instructions });
		case "ping":
			if (modern) break;
			return done({});
		case "tools/list":
			return done({ tools: listTools(), ...(modern ? CACHE : {}) });
		case "tools/call": {
			const name = String(params.name);
			if (!Object.prototype.hasOwnProperty.call(TOOLS, name)) return fail(modern ? 400 : 200, -32602, `Unknown tool: ${name.slice(0, 64)}`);
			const args = isObject(params.arguments) ? params.arguments : {};
			const problem = badArguments(TOOLS[name].inputSchema, args);
			const said = (reason: string): McpAnswer => done({ content: [{ type: "text", text: reason }], isError: true });
			if (problem) return said(problem);
			try {
				const result = await TOOLS[name].run(args, host);
				return done({ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: false });
			} catch (error) {
				if (error instanceof ToolProblem) return said(error.message);
				logger.error(`answerMcp - ${name}: ${error}`);
				return said("The server could not answer. Try again in a moment");
			}
		}
	}
	return fail(modern ? 404 : 200, -32601, `Unknown method: ${method.slice(0, 64)}`);
};

export { answerMcp };
