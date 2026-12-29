// What a plugin can ask the server for, and nothing else: a small storage of its
// own, who a pubkey is here, a few Nostr lookups and requests to the outside.
// Every argument comes from the plugin and is checked as such.
import { dbMultiSelect } from "../database/core.js";
import { getPubkeyFollowers, getPubkeyFollowing, getPubkeyMetadata } from "../nostr/NIP01.js";
import { initRedis } from "../redis/client.js";
import type { RedisService } from "../redis/core.js";
import { isPublicUrl } from "../security/urls.js";
import type { PluginPermission } from "../../interfaces/plugins.js";
import { HEX64 } from "../../interfaces/nostr.js";


const MAX_KEY = 200;
const MAX_VALUE = 256 * 1024;
const DAY = 86400;
const MAX_TTL = 30 * DAY;

const MAX_BODY = 1024 * 1024;
const MAX_HOPS = 4;
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];

const FAMILIES: { [family: string]: PluginPermission } = { storage: "storage", users: "users", nostr: "nostr", fetch: "network" };

let redis: RedisService | null = null;
const storage = async (): Promise<RedisService> => redis ??= await initRedis(1, false);

const storageKey = (plugin: string, key: unknown): string => {
	if (typeof key != "string" || key == "" || key.length > MAX_KEY) throw new Error(`A storage key is a text of 1 to ${MAX_KEY} characters`);
	return `plugins:${plugin}:${key}`;
};

const storageSet = async (plugin: string, key: unknown, value: unknown, seconds: unknown): Promise<boolean> => {
	const text = JSON.stringify(value);
	if (text === undefined) throw new Error("That value can't be stored");
	if (text.length > MAX_VALUE) throw new Error(`A stored value can't be over ${MAX_VALUE / 1024} KB`);
	// Always with an end: what a plugin forgets must not stay in Redis for good.
	const ttl = Math.min(Math.max(Math.round(Number(seconds)) || DAY, 1), MAX_TTL);
	return (await storage()).set(storageKey(plugin, key), text, { EX: ttl });
};

interface PluginUser {
	registered: boolean;
	addresses: { name: string; domain: string; since: number }[];
	// When its oldest address was registered, in seconds. 0 without one.
	since: number;
}

// The relay asks for the same authors again and again.
const USER_SECONDS = 30;
const users = new Map<string, { at: number; user: Promise<PluginUser> }>();

const readUser = async (pubkey: string): Promise<PluginUser> => {
	const rows = await dbMultiSelect(["username", "domain", "date"], "registered", "hex = ? AND active = 1", [pubkey], false);
	const addresses = (rows || []).map((row: any) => ({ name: String(row.username), domain: String(row.domain), since: Math.floor(new Date(row.date).getTime() / 1000) || 0 }));
	return { registered: addresses.length > 0, addresses, since: addresses.reduce((oldest, address) => oldest == 0 || address.since < oldest ? address.since : oldest, 0) };
};

const userOf = (pubkey: unknown): Promise<PluginUser> => {
	if (typeof pubkey != "string" || !HEX64.test(pubkey)) return Promise.resolve({ registered: false, addresses: [], since: 0 });
	const now = Date.now();
	const known = users.get(pubkey);
	if (known && now - known.at < USER_SECONDS * 1000) return known.user;
	if (users.size >= 5000) users.clear();
	const user = readUser(pubkey);
	users.set(pubkey, { at: now, user });
	user.catch(() => users.delete(pubkey));
	return user;
};

// Each lookup asks other relays and takes about a second: kept for a while, and one at a time per key.
const NOSTR_SECONDS = 600;
const lookups = new Map<string, { at: number; answer: Promise<unknown> }>();
const NOSTR: { [method: string]: (pubkey: string) => Promise<unknown> } = {
	"nostr.profile": getPubkeyMetadata,
	"nostr.following": getPubkeyFollowing,
	"nostr.followers": getPubkeyFollowers,
};

const nostrLookup = (method: string, pubkey: unknown): Promise<unknown> => {
	if (typeof pubkey != "string" || !HEX64.test(pubkey)) throw new Error("A pubkey is 64 hex characters");
	const now = Date.now();
	const key = `${method}:${pubkey}`;
	const known = lookups.get(key);
	if (known && now - known.at < NOSTR_SECONDS * 1000) return known.answer;
	if (lookups.size >= 300) lookups.clear();
	const answer = NOSTR[method](pubkey).then(found => JSON.parse(JSON.stringify(found ?? null)));
	lookups.set(key, { at: now, answer });
	answer.catch(() => lookups.delete(key));
	return answer;
};

interface PluginResponse {
	ok: boolean;
	status: number;
	headers: { [name: string]: string };
	body: string;
	// The body was longer than what a plugin can read.
	cut: boolean;
}

/**
 * A request to the outside for a plugin: only to public addresses, every
 * redirect checked again, with a time limit and a body cut at 1 MB.
 * @param url - Where to.
 * @param options - method, headers, body (text) and timeout in ms.
 */
const outsideFetch = async (url: unknown, options: any): Promise<PluginResponse> => {
	if (typeof url != "string" || url.length > 2000) throw new Error("The address is not valid");
	let method = String(options?.method || "GET").toUpperCase();
	if (!METHODS.includes(method)) throw new Error(`The method can be: ${METHODS.join(", ")}`);
	let body: string | undefined = typeof options?.body == "string" ? options.body : undefined;
	if (body !== undefined && body.length > MAX_BODY) throw new Error("The body can't be over 1 MB");

	const headers: { [name: string]: string } = {};
	for (const [name, value] of Object.entries(options?.headers && typeof options.headers == "object" ? options.headers : {}).slice(0, 30)) {
		if (typeof value != "string" || value.length > 4000 || !/^[A-Za-z0-9-]{1,60}$/.test(name)) continue;
		if (["host", "content-length", "connection", "transfer-encoding"].includes(name.toLowerCase())) continue;
		headers[name.toLowerCase()] = value;
	}

	const signal = AbortSignal.timeout(Math.min(Math.max(Number(options?.timeout) || 5000, 100), 15000));
	let target = url;
	for (let hop = 0; hop < MAX_HOPS; hop++) {
		if (!await isPublicUrl(target)) throw new Error("Only public addresses can be asked");
		const response = await fetch(target, { method, headers, body: method == "GET" || method == "HEAD" ? undefined : body, redirect: "manual", signal });

		const location = response.headers.get("location");
		if (response.status >= 300 && response.status < 400 && location) {
			await response.body?.cancel().catch(() => undefined);
			if (response.status == 303 || ((response.status == 301 || response.status == 302) && method == "POST")) { method = "GET"; body = undefined; }
			// What was meant for the first address doesn't follow to another one.
			if (new URL(location, target).host != new URL(target).host) { delete headers.authorization; delete headers.cookie; delete headers["x-nostrcheck-signature"]; }
			target = new URL(location, target).href;
			continue;
		}

		const chunks: Buffer[] = [];
		let size = 0;
		let cut = false;
		if (response.body) {
			for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
				const room = MAX_BODY - size;
				if (chunk.length > room) { chunks.push(Buffer.from(chunk.subarray(0, room))); cut = true; break; }
				chunks.push(Buffer.from(chunk));
				size += chunk.length;
			}
		}
		return {
			ok: response.ok, status: response.status, cut,
			headers: Object.fromEntries([...response.headers.entries()].filter(([name]) => name != "set-cookie").slice(0, 40)),
			body: Buffer.concat(chunks).toString("utf8"),
		};
	}
	throw new Error("Too many redirects");
};

/**
 * Answers what a plugin asked through its context.
 * @param plugin - Its name and the permissions of its manifest.
 * @param method - "storage.get", "users.get", "nostr.following", "fetch"...
 * @param args - As the plugin passed them.
 * @returns The answer, as plain data. Throws with a sentence for the plugin's author.
 */
const pluginService = async (plugin: { name: string; permissions: PluginPermission[] }, method: string, args: unknown[]): Promise<unknown> => {
	const needs = FAMILIES[method.split(".")[0]];
	if (!needs) throw new Error(`There is no ${method}`);
	if (!plugin.permissions.includes(needs)) throw new Error(`It uses ${method} without "${needs}" in the permissions of its manifest`);

	if (method == "storage.get") {
		const text = await (await storage()).get(storageKey(plugin.name, args[0]));
		try { return text == null ? null : JSON.parse(text); } catch { return null; }
	}
	if (method == "storage.set") return storageSet(plugin.name, args[0], args[1], args[2]);
	if (method == "storage.delete") return (await storage()).del(storageKey(plugin.name, args[0]));
	if (method == "users.get") return userOf(args[0]);
	if (Object.hasOwn(NOSTR, method)) return nostrLookup(method, args[0]);
	if (method == "fetch") return outsideFetch(args[0], args[1]);
	throw new Error(`There is no ${method}`);
};

/** Forgets who is who and what the relays said: asked again from now. Done when the plugins are reloaded. */
const forgetLookups = (): void => {
	users.clear();
	lookups.clear();
};

export { pluginService, outsideFetch, forgetLookups };
export type { PluginUser, PluginResponse };
