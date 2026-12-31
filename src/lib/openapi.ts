// The registration of names as OpenAPI (openapis.org), for the programs that read an API by themselves.
import { getConfig, isModuleEnabled } from "./config/core.js";
import { getDomains } from "./domains.js";

type Json = Record<string, unknown>;

const text = (description: string, example?: string): Json => ({ type: "string", description, ...(example ? { example } : {}) });
const jsonOf = (properties: Json, required: string[]): Json => ({ "application/json": { schema: { type: "object", properties, required } } });
const answer = (description: string, properties: Json, required: string[]): Json => ({ description, content: jsonOf(properties, required) });
const failure = (description: string): Json => ({ description, content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } });

const STATUS = { type: "string", enum: ["success"] };
const INVOICE = {
	payment_request: text("Lightning invoice to pay. Empty when there is nothing to pay."),
	satoshi: { type: "integer", description: "What the invoice costs, in sats." },
};

/**
 * How to register names on this server, with its own domains.
 * @param host - The host of the site it is asked on.
 * @returns The document, null when no domain takes registrations.
 */
const registerSpec = async (host: string): Promise<Json | null> => {
	const domains = Object.entries(await getDomains()).filter(([domain]) => isModuleEnabled("register", domain));
	if (domains.length == 0) return null;

	const base = "/api/v2/register";
	const name = { ...text("The part before the @. Letters, numbers, - and _.", "maria"), pattern: "^[a-zA-Z0-9_-]+$" };
	const domain = { type: "string", enum: domains.map(([domain]) => domain), description: "One of the domains of this server." };
	const pubkey = text("Public key, as npub or in hex. Never a private one.", "npub1...");

	const paths: Json = {
		[`${base}/available`]: { get: {
			operationId: "checkName",
			summary: "Whether a name is free and what it costs",
			parameters: [
				{ name: "name", in: "query", required: true, schema: name },
				{ name: "domain", in: "query", required: true, schema: domain },
			],
			responses: {
				200: answer("The name can be registered, or why not", {
					status: STATUS,
					available: { type: "boolean" },
					name: text("The name, in lower case."),
					domain: text("Its domain."),
					price: { type: ["integer", "null"], description: "In sats, paid once. null when it is free of charge." },
					reason: text("Why the name can't be used."),
				}, ["status", "available"]),
				400: failure("No name"),
				403: failure("The domain takes no registrations"),
				429: failure("Too many requests"),
			},
		} },
		[base]: { post: {
			operationId: "registerName",
			summary: "Registers a name for a public key",
			description: "Signed by that key, it works at once or when the invoice is paid. Not signed, the server sends a code to the key by private message, for register/validate. Each connection can register a few names a day, so send it from the device of the person.",
			security: [{ nostr: [] }, {}],
			requestBody: { required: true, content: jsonOf({
				pubkey, username: name, domain,
				inviteCode: text("Only when the domain asks for one."),
			}, ["pubkey", "username", "domain"]) },
			responses: {
				200: answer("Registered, or waiting for the code or the payment", {
					status: STATUS,
					message: text("What is left to do."),
					otc: { type: "boolean", description: "true when a code was sent and the name waits for it." },
					...INVOICE,
				}, ["status", "message", "otc", "payment_request", "satoshi"]),
				400: failure("Something is missing"),
				401: failure("The signature or the invitation is not valid, or the name is badly written"),
				403: failure("The key or the domain can't register"),
				406: failure("The name is taken or reserved, or the key has one on that domain"),
				422: failure("The public key is badly written"),
				429: failure("Too many registrations from this connection"),
				503: failure("There is no invoice, the wallet is not answering"),
			},
		} },
		[`${base}/validate`]: { post: {
			operationId: "confirmCode",
			summary: "Confirms the code of a registration that was not signed",
			requestBody: { required: true, content: jsonOf({ otc: text("The code.", "123456"), domain, pubkey, username: name }, ["otc", "domain", "pubkey"]) },
			responses: {
				200: answer("The name works, or waits for the payment", { status: STATUS, message: text("What is left to do."), ...INVOICE }, ["status", "message"]),
				401: failure("The code is wrong or too old"),
				406: failure("Somebody else registered the name meanwhile"),
				409: failure("Another name was asked for with this key meanwhile"),
				429: failure("Too many attempts"),
			},
		} },
		"/api/v2/domains": { get: {
			operationId: "listDomains",
			summary: "The domains of the server and their rules",
			responses: { 200: answer("By domain", { availableDomains: { type: "object", additionalProperties: { type: "object", properties: {
				requirepayment: { type: "boolean" },
				requireinvite: { type: "boolean" },
				maxsatoshi: { type: "integer", description: "What the shortest names cost, in sats." },
				freeGB: { type: "number", description: "Storage that comes with a name." },
				minUsernameLength: { type: "integer" },
				maxUsernameLength: { type: "integer" },
			} } } }, ["availableDomains"]) },
		} },
	};

	if (isModuleEnabled("nostraddress", host)) paths["/.well-known/nostr.json"] = { get: {
		operationId: "lookUpName",
		summary: "The key of a name (NIP-05). Ask on the domain of the name to know when it works",
		parameters: [{ name: "name", in: "query", required: true, schema: name }],
		responses: {
			200: answer("The name works", { names: { type: "object", additionalProperties: { type: "string" }, description: "Public key in hex, by name." } }, ["names"]),
			404: failure("Nobody has it, or it is not paid yet"),
		},
	} };

	return {
		openapi: "3.1.0",
		info: {
			title: `Nostr addresses on ${host}`,
			version: String(getConfig(null, ["version"])),
			description: `Register names for Nostr users. With examples at https://${host}/documentation/names`,
		},
		servers: [{ url: `https://${host}` }],
		paths,
		components: {
			securitySchemes: { nostr: { type: "apiKey", in: "header", name: "Authorization", description: "NIP-98: the word Nostr, a space, and an event of kind 27235 in base64, with the tags u (the full address) and method, signed by the key that registers. Good for 60 seconds and one request." } },
			schemas: { Error: { type: "object", properties: { status: { type: "string", enum: ["error"] }, message: text("Can be shown to the person as it is.") }, required: ["status"] } },
		},
	};
};

export { registerSpec };
