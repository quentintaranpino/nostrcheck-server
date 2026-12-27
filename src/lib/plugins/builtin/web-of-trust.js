// Only for people a key you choose follows (or who follow it), and optionally
// for the people those follow too.
import { decode } from "nostr-tools/nip19";

const HEX = /^[0-9a-f]{64}$/;
// Keys per stored piece: a stored value has a size limit.
const PIECE = 3000;
const MAX_KEYS = 100000;
// Second circle: how many of the first are asked, and how many at once.
const MAX_FIRST = 500;
const AT_ONCE = 4;

// One list per reference and shape, in the worker's memory. Gone when it restarts,
// read back from the storage then.
const lists = new Map();

const referenceOf = (ctx) => {
	const typed = String(ctx.settings.reference || "").trim();
	if (typed == "") return ctx.server.pubkey;
	if (HEX.test(typed.toLowerCase())) return typed.toLowerCase();
	try {
		const key = decode(typed);
		if (key.type == "npub") return key.data;
	} catch { /* said below */ }
	throw new Error("The key to trust from is not a valid npub or hex key");
};

const save = async (name, keys, hours, ctx) => {
	const pieces = Math.ceil(keys.length / PIECE);
	for (let i = 0; i < pieces; i++) await ctx.storage.set(`${name}:${i}`, keys.slice(i * PIECE, (i + 1) * PIECE), hours * 3600);
	await ctx.storage.set(name, { pieces, at: Date.now() }, hours * 3600);
};

const restore = async (name, ctx) => {
	const head = await ctx.storage.get(name);
	if (!head?.pieces) return null;
	const keys = [];
	for (let i = 0; i < head.pieces; i++) {
		const piece = await ctx.storage.get(`${name}:${i}`);
		if (!Array.isArray(piece)) return null;
		keys.push(...piece);
	}
	return { keys: new Set(keys), at: head.at };
};

const firstCircle = async (reference, who, ctx) => {
	const keys = new Set([reference]);
	if (who != "followers") for (const key of await ctx.nostr.following(reference)) if (HEX.test(key)) keys.add(key);
	if (who != "followed") for (const key of await ctx.nostr.followers(reference)) if (HEX.test(key)) keys.add(key);
	return keys;
};

// Asks who each of the first circle follows, a few at a time. It takes minutes:
// it runs while the first circle is already being used.
const secondCircle = async (first, ctx) => {
	const keys = new Set(first);
	const waiting = [...first].slice(0, MAX_FIRST);
	const work = async () => {
		while (waiting.length > 0 && keys.size < MAX_KEYS) {
			const found = await ctx.nostr.following(waiting.pop()).catch(() => []);
			for (const key of found) if (HEX.test(key) && keys.size < MAX_KEYS) keys.add(key);
		}
	};
	await Promise.all(Array.from({ length: AT_ONCE }, work));
	return keys;
};

// Makes the list again. The first circle is usable as soon as it arrives; with
// the second on, the rest replaces it when complete, minutes later.
const refresh = (name, list, reference, ctx) => {
	const { who, depth } = ctx.settings;
	const hours = Math.max(Number(ctx.settings.hours) || 6, 1);

	list.first = firstCircle(reference, who, ctx).then((first) => {
		if (first.size <= 1) throw new Error("The list came back empty: the relays didn't answer, or that key follows nobody");
		if (depth != "2" || !list.keys) list.keys = first;
		return first;
	});
	list.building = list.first
		.then(first => depth == "2" ? secondCircle(first, ctx) : first)
		.then((all) => {
			Object.assign(list, { keys: all, at: Date.now() });
			ctx.log.info(`${all.size} keys trusted from ${reference.slice(0, 8)}`);
			return save(name, [...all], hours, ctx);
		})
		.catch((error) => {
			ctx.log.warn(`the list could not be made: ${error.message}`);
			// Tried again in a minute, not on every upload.
			list.at = Date.now() - hours * 3600 * 1000 + 60000;
		})
		.finally(() => { list.building = null; });
};

const trusted = async (ctx) => {
	const reference = referenceOf(ctx);
	const name = `wot:${reference}:${ctx.settings.who}:${ctx.settings.depth}`;
	const maxAge = Math.max(Number(ctx.settings.hours) || 6, 1) * 3600 * 1000;

	let list = lists.get(name);
	if (!list) {
		lists.set(name, list = { keys: null, at: 0, first: null, building: null, restored: null });
		list.restored = restore(name, ctx).catch(() => null).then(found => Object.assign(list, found || {}));
	}
	await list.restored;
	if (Date.now() - list.at > maxAge && !list.building) refresh(name, list, reference, ctx);
	// An old list is better than making everybody wait for the new one.
	if (!list.keys && list.first) await list.first;
	if (!list.keys) throw new Error("The list is not ready yet");
	return list.keys;
};

const check = (setting) => async (data, ctx) => {
	if (!ctx.settings[setting]) return true;
	return (await trusted(ctx)).has(data.pubkey) ? true : "only for people this server's circle follows";
};

export default {
	name: "Web of trust",
	description: "Only for the people a key follows or who follow it, and if you want, their circle too.",
	about: [
		"It starts from a key, yours or the one you choose, and lets through the people it follows, the ones who follow it or both. With the second circle, also the people those follow.",
		"It keeps out most spam without looking at anything of what is sent. It also keeps out anybody new that nobody in your circle follows yet.",
		"The list is made from other relays and made again every few hours. The second circle takes some minutes the first time, and until it is ready only the first one passes.",
	],
	version: "2.0.0",
	author: "nostrcheck",
	permissions: ["nostr", "storage"],
	order: 30,
	timeout: 10000,
	testWith: ["who"],
	settings: [
		{ key: "reference", type: "text", label: "Trust from", placeholder: "npub1...", help: "The key whose circle counts. Empty: the server's own key." },
		{ key: "who", type: "choice", label: "Who passes", default: "followed", options: [{ value: "followed", label: "Who it follows" }, { value: "followers", label: "Who follows it" }, { value: "either", label: "Both" }] },
		{ key: "depth", type: "choice", label: "How far", default: "1", options: [{ value: "1", label: "Only them" }, { value: "2", label: "Also who they follow" }], help: "The second takes some minutes to be complete the first time." },
		{ key: "hours", type: "number", label: "Make the list again every (hours)", default: 6, min: 1, max: 720 },
		{ key: "uploads", type: "switch", label: "Uploads", default: true },
		{ key: "relay", type: "switch", label: "Relay events", default: false },
	],
	hooks: {
		"upload.before": check("uploads"),
		"event.before": check("relay"),
	},
};
