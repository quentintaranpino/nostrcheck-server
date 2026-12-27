// The inside of a plugin's worker thread: loads the one plugin file, tells the
// server what it says about itself, and runs its hooks when asked. Everything the
// plugin gets from the server travels as messages (worker.ts is the other end).
// Plain JavaScript on purpose: the worker starts it as it is, in development, in
// production and in the tests.
import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";

// What the first format called modules.
const LEGACY_HOOKS = { "": ["upload.before", "event.before"], media: ["upload.before"], relay: ["event.before"] };

const send = (message) => parentPort.postMessage(message);

let sequence = 0;
const waiting = new Map();

// Asks the server for something and waits for its answer.
const ask = (method, args) => new Promise((resolve, reject) => {
	const id = ++sequence;
	waiting.set(id, { resolve, reject });
	try {
		send({ t: "rpc", id, method, args });
	} catch (error) {
		waiting.delete(id);
		reject(new Error(`${method}: what was passed can't be sent to the server (${error.message})`));
	}
});

const inWords = (part) => {
	if (part instanceof Error) return part.stack || part.message;
	if (typeof part == "string") return part;
	try { return JSON.stringify(part); } catch { return String(part); }
};
const log = (level) => (...parts) => send({ t: "log", level, text: parts.map(inWords).join(" ").slice(0, 2000) });

const contextOf = (message) => ({
	hook: message.hook,
	domain: message.env.domain,
	host: message.env.host,
	server: message.env.server,
	settings: message.env.settings,
	dryRun: message.dry == true,
	log: { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") },
	storage: {
		get: (key) => ask("storage.get", [key]),
		set: (key, value, seconds) => ask("storage.set", [key, value, seconds]),
		delete: (key) => ask("storage.delete", [key]),
	},
	users: { get: (pubkey) => ask("users.get", [pubkey]) },
	nostr: {
		profile: (pubkey) => ask("nostr.profile", [pubkey]),
		following: (pubkey) => ask("nostr.following", [pubkey]),
		followers: (pubkey) => ask("nostr.followers", [pubkey]),
	},
	fetch: async (url, options = {}) => {
		const answer = await ask("fetch", [String(url), { method: options.method, headers: options.headers, body: options.body, timeout: options.timeout }]);
		return { ...answer, text: () => answer.body, json: () => JSON.parse(answer.body) };
	},
});

// An old plugin reaching for what plugins no longer get says so, instead of failing with "undefined".
const strict = (name, target) => new Proxy(target, {
	get: (object, key) => {
		if (typeof key == "symbol" || key == "then" || key in object) return object[key];
		throw new Error(`It has the old plugin format and uses ${name}.${String(key)}, which plugins no longer get. See plugins/README.md`);
	},
});

// What the plugins shipped until 0.8.0 used of their "globals", over the new context.
const legacyGlobals = (ctx) => strict("globals", {
	config: strict("globals.config", { server: strict("globals.config.server", { pubkey: ctx.server.pubkey, host: ctx.domain }) }),
	logger: ctx.log,
	redis: strict("globals.redis", {
		get: async (key) => {
			const value = await ctx.storage.get(String(key));
			return value == null ? null : typeof value == "string" ? value : JSON.stringify(value);
		},
		set: (key, value, options = {}) => ctx.storage.set(String(key), String(value), Number(options.EX) || 3600),
		del: (key) => ctx.storage.delete(String(key)),
	}),
	nostr: strict("globals.nostr", {
		NIP01: strict("globals.nostr.NIP01", {
			getPubkeyMetadata: ctx.nostr.profile,
			getPubkeyFollowing: ctx.nostr.following,
			getPubkeyFollowers: ctx.nostr.followers,
		}),
	}),
	registered: strict("globals.registered", {
		getUsernames: async (pubkey) => (await ctx.users.get(pubkey)).addresses.map(address => ({ username: address.name, domain: address.domain })),
	}),
});

const handlers = {};

const loadLegacy = (factory) => {
	const made = factory();
	if (typeof made?.execute != "function" || typeof made.module != "string") throw new Error("It has the old plugin format without its 'execute' function or its 'module'");
	const hooks = LEGACY_HOOKS[made.module];
	if (!hooks) throw new Error(`It has the old plugin format for a module that doesn't exist: ${made.module}`);
	for (const hook of hooks) {
		handlers[hook] = async (data, ctx) => {
			const input = { module: hook == "upload.before" ? "media" : "relay", pubkey: data.pubkey, filename: data.filename, ip: data.ip, event: data.event };
			return (await made.execute(input, legacyGlobals(ctx))) === true;
		};
	}
	return { hooks, order: made.order, permissions: ["users", "nostr", "storage"], legacy: true };
};

const load = async () => {
	const plugin = (await import(pathToFileURL(workerData.file).href)).default;
	if (typeof plugin == "function") return loadLegacy(plugin);
	if (!plugin || typeof plugin != "object" || !plugin.hooks || typeof plugin.hooks != "object") throw new Error("It doesn't export a plugin: 'export default { hooks: { ... } }'. See plugins/README.md");
	for (const [hook, handler] of Object.entries(plugin.hooks)) {
		if (typeof handler != "function") throw new Error(`Its hook ${hook} is not a function`);
		handlers[hook] = handler;
	}
	const { name, description, about, version, author, permissions, settings, kinds, order, onError, timeout, testWith } = plugin;
	return { name, description, about, version, author, permissions, settings, kinds, order, onError, timeout, testWith, hooks: Object.keys(handlers) };
};

// What a hook returned, as something a message can carry.
const plain = (value) => {
	if (value === undefined || value === null || typeof value == "boolean" || typeof value == "string") return value;
	if (typeof value == "object") return { allow: value.allow === true, reason: typeof value.reason == "string" ? value.reason : "", note: typeof value.note == "string" ? value.note : "" };
	return false;
};

const errorText = (error) => String(error?.message || error).slice(0, 500);

parentPort.on("message", async (message) => {
	if (message.t == "ping") return send({ t: "pong", id: message.id });
	if (message.t == "res") {
		const call = waiting.get(message.id);
		if (!call) return;
		waiting.delete(message.id);
		return message.ok ? call.resolve(message.value) : call.reject(new Error(message.error));
	}
	if (message.t != "call") return;
	try {
		const handler = handlers[message.hook];
		if (!handler) throw new Error(`It has no hook ${message.hook}`);
		send({ t: "done", id: message.id, ok: true, value: plain(await handler(message.data, contextOf(message))) });
	} catch (error) {
		send({ t: "done", id: message.id, ok: false, error: errorText(error) });
	}
});

// A promise nobody waits for must not take the worker, and the calls beside it, down.
process.on("unhandledRejection", (error) => log("error")("error nobody caught:", error));
process.on("uncaughtException", (error) => log("error")("error nobody caught:", error));

try {
	// Round trip through JSON: only plain data leaves, whatever the file exported.
	send({ t: "ready", manifest: JSON.parse(JSON.stringify(await load())) });
} catch (error) {
	send({ t: "failed", error: errorText(error) });
}
