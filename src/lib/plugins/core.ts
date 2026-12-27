// Plugins: the owner's own checks and reactions. Each file runs in a worker
// thread of its own (worker.ts); here is which ones there are, which listen to
// what in each domain, and what happens when one refuses, fails or hangs.
import crypto from "crypto";
import * as fs from "fs";
import path from "path";

import { logger } from "../logger.js";
import { getConfig, getTenants, isModuleEnabled } from "../config/core.js";
import { getLocalFolder } from "../storage/local.js";
import { setPluginCards } from "../frontend/settings/plugins.js";
import type { PluginCard } from "../frontend/settings/plugins.js";
import { pluginHooks, pluginPermissions } from "../../interfaces/plugins.js";
import type { PluginEnv, PluginError, PluginHook, PluginInfo, PluginManifest, PluginOnError, PluginTestResult, PluginTestWith, PluginVerdict } from "../../interfaces/plugins.js";
import { NAME, cleanText, readAnswer, resolveSettings, validateManifest } from "./manifest.js";
import { forgetLookups, pluginService } from "./services.js";
import { PluginTimeout, PluginWorker } from "./worker.js";

// The ones that come with the server. The folder of the config is the owner's:
// Docker mounts it from the host, so nothing shipped there would ever update.
const BUILTIN = path.resolve("./src/lib/plugins/builtin");

// Failures in a row before a plugin is left alone for a while.
const MAX_FAILURES = 5;
const PAUSE_MS = 60 * 1000;
// Calls of one plugin at the same time, how many more can wait their turn, and
// what can wait to be told to it. Past that the call fails: the server's memory
// is not a slow plugin's queue.
const MAX_ACTIVE = 32;
const MAX_WAITING = 1000;
const MAX_QUEUE = 200;
const TELL_AT_ONCE = 2;
const AFTER_MS = 15000;
const LOG_LINES = 30;
const LOG_WINDOW_MS = 10000;

const FAILED_REASON = "this server can't check it right now, try again later";
const NO_REASON = "not allowed by this server";

interface Step {
	plugin: Loaded;
	env: PluginEnv;
	onError: PluginOnError;
	kinds: Set<number> | null;
	order: number;
	timeout: number;
}

interface Job { step: Step; hook: PluginHook; data: object }

interface Loaded {
	name: string;
	source: "builtin" | "own";
	worker: PluginWorker;
	// Null while it can't be used: problems says why.
	manifest: PluginManifest | null;
	problems: string[];
	// Switched on in the config, but its file is gone.
	missing: boolean;
	calls: number;
	refused: number;
	errors: number;
	timeouts: number;
	dropped: number;
	totalMs: number;
	lastErrors: PluginError[];
	failures: number;
	pausedUntil: number;
	active: number;
	waiting: (() => void)[];
	queue: Job[];
	telling: number;
	// Tests from the settings page going on.
	testing: number;
	logLines: number;
	logSince: number;
}

let loaded = new Map<string, Loaded>();
// The steps of a hook on a host, kept until the settings change: nothing is
// read from the config while uploads and events go by.
const plans = new Map<string, Step[]>();

const PASS: PluginVerdict = Object.freeze({ allowed: true, reason: "", failed: false });
const passing = Promise.resolve(PASS);
const NO_ENV: PluginEnv = Object.freeze({ domain: "", host: "", server: { pubkey: "" }, settings: {} });

const isBefore = (hook: PluginHook): boolean => pluginHooks[hook].before;

// cdn. and relay. are their domain, as for the config.
const domainOf = (host: string): string => {
	const domains = new Set(getTenants().map(tenant => tenant.domain));
	let name = (host || "").toLowerCase();
	while (name.split(".").length > 2 && !domains.has(name)) name = name.split(".").slice(1).join(".");
	return name;
};

const writeLog = (plugin: Loaded, level: string, text: string): void => {
	const now = Date.now();
	if (now - plugin.logSince > LOG_WINDOW_MS) { plugin.logSince = now; plugin.logLines = 0; }
	if (++plugin.logLines > LOG_LINES) return;
	const line = `plugin ${plugin.name} - ${cleanText(text, 500)}${plugin.logLines == LOG_LINES ? " (it writes too much, the rest of these seconds is left out)" : ""}`;
	if (level == "error") logger.error(line);
	else if (level == "warn") logger.warn(line);
	else if (level == "debug") logger.debug(line);
	else logger.info(line);
};

const newPlugin = (name: string, file: string, source: "builtin" | "own"): Loaded => {
	const plugin: Loaded = {
		name, source, manifest: null, problems: [], missing: false,
		worker: null as unknown as PluginWorker,
		calls: 0, refused: 0, errors: 0, timeouts: 0, dropped: 0, totalMs: 0, lastErrors: [],
		failures: 0, pausedUntil: 0, active: 0, waiting: [], queue: [], telling: 0, testing: 0, logLines: 0, logSince: 0,
	};
	plugin.worker = new PluginWorker(file,
		(method, args) => pluginService({ name, permissions: plugin.manifest?.permissions || [] }, method, args),
		(level, text) => writeLog(plugin, level, text));
	return plugin;
};

// Its code runs in the worker, also to say what it is: nothing of a plugin runs here.
const inspect = async (plugin: Loaded): Promise<void> => {
	try {
		const checked = validateManifest(await plugin.worker.start(), plugin.name);
		plugin.manifest = checked.manifest;
		plugin.problems = checked.problems;
	} catch (error) {
		plugin.problems = [cleanText(error instanceof Error ? error.message : String(error), 300) || "It can't be loaded"];
	}
	if (!plugin.manifest) {
		logger.warn(`initAllPlugins - Plugin ${plugin.name} can't be used: ${plugin.problems.join(". ")}`);
		await plugin.worker.stop();
	}
};

/** Whether a name is one of the server's own plugins. */
const isBuiltin = (name: string): boolean => fs.existsSync(path.join(BUILTIN, `${name}.js`));

/**
 * Loads a file to see whether it is a plugin, without keeping it.
 * @param name - The name it would have.
 * @param file - Where it is.
 * @returns What is wrong with it, nothing when it can be used.
 */
const tryFile = async (name: string, file: string): Promise<string[]> => {
	const plugin = newPlugin(name, file, "own");
	await inspect(plugin);
	await plugin.worker.stop();
	return plugin.problems;
};

const scopes = (): string[] => ["", ...getTenants().map(tenant => tenant.domain)];

const isUsed = (name: string): boolean => scopes().some(scope => getConfig(scope, ["plugins", "list", name, "enabled"]) === true);

// A plugin nobody has switched on doesn't keep a thread.
const settle = (): void => {
	for (const plugin of loaded.values()) {
		if (plugin.worker.running && plugin.active == 0 && plugin.telling == 0 && plugin.testing == 0 && !isUsed(plugin.name)) plugin.worker.stop();
	}
};

const HOOK_ORDER = Object.keys(pluginHooks) as PluginHook[];
const inWords = (items: string[]): string => items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

const cardOf = (plugin: Loaded): PluginCard => {
	const manifest = plugin.manifest;
	const hooks = HOOK_ORDER.filter(hook => manifest?.hooks.includes(hook));
	const checks = hooks.filter(isBefore).map(hook => pluginHooks[hook].what);
	const told = hooks.filter(hook => !isBefore(hook)).map(hook => pluginHooks[hook].what);
	const facts = [
		[manifest?.version ? `Version ${manifest.version}` : "", manifest?.author ? `by ${manifest.author}` : ""].filter(Boolean).join(" "),
		plugin.source == "builtin" ? "Comes with the server" : "Yours",
		checks.length > 0 ? `Can refuse ${inWords(checks)}` : "",
		told.length > 0 ? `Is told about ${inWords(told)}` : "",
		manifest && manifest.permissions.length > 0 ? `Asks for ${inWords(manifest.permissions.map(permission => pluginPermissions[permission]))}` : "",
	].filter(Boolean);

	const notes: PluginCard["notes"] = [];
	if (!manifest) notes.push({ tone: "danger", text: `It can't be used. ${plugin.problems.join(". ")}.` });
	if (manifest?.legacy) notes.push({ tone: "warning", text: "It has the old plugin format. It still runs, without reasons or settings of its own. plugins/README.md says how to bring it up to date." });

	return {
		name: plugin.name,
		title: manifest?.name || plugin.name,
		description: manifest?.description || "",
		about: manifest?.about || [],
		facts, notes,
		usable: manifest != null,
		own: plugin.source == "own" && !plugin.missing,
		tries: manifest?.tries || [],
		// One that can't be loaded stands in every check, so what it does there has to be choosable.
		gates: manifest ? checks.length > 0 : !plugin.missing,
		order: manifest?.order ?? 100,
		onError: manifest?.onError || "refuse",
		settings: manifest?.settings || [],
	};
};

let loading: Promise<boolean> | null = null;

const loadAll = async (): Promise<boolean> => {
	const found = new Map<string, { file: string; source: "builtin" | "own" }>();
	const scan = (folder: string, source: "builtin" | "own"): void => {
		let files: string[] = [];
		try { files = fs.readdirSync(folder); } catch { return; }
		for (const file of files.sort()) {
			if (!file.endsWith(".js")) continue;
			const name = file.slice(0, -3);
			if (!NAME.test(name)) { logger.warn(`initAllPlugins - Skipping plugin file with non-standard name: ${file}`); continue; }
			// An own file with the name of one of the server's takes its place.
			found.set(name, { file: path.resolve(folder, file), source });
		}
	};
	scan(BUILTIN, "builtin");
	const configPath = getConfig(null, ["plugins", "path"]);
	const own = configPath ? getLocalFolder(configPath) : "";
	if (own) scan(own, "own");
	else logger.warn(`initAllPlugins - The folder for your own plugins is not there: ${configPath || "plugins.path is empty"}`);

	const fresh = new Map<string, Loaded>();
	const plugins = [...found].map(([name, at]) => newPlugin(name, at.file, at.source));
	await Promise.all(plugins.map(inspect));

	// Switched on and not there: it does nothing, and that is said where its owner looks.
	const gone = new Set<string>();
	for (const scope of scopes()) {
		const list = getConfig(scope, ["plugins", "list"]) || {};
		for (const name of Object.keys(list)) if (list[name]?.enabled === true && !found.has(name) && NAME.test(name)) gone.add(name);
	}
	for (const name of gone) {
		const plugin = newPlugin(name, "", "own");
		plugin.missing = true;
		plugin.problems = ["It is switched on, but its file is not in the folder anymore, so it checks nothing. The plugins that came with the server before 0.8.0 have new names: turn the new one on, and this one off"];
		plugins.push(plugin);
		logger.error(`initAllPlugins - Plugin ${name} is switched on but its file is gone: it checks nothing`);
	}
	for (const plugin of plugins.sort((a, b) => a.name.localeCompare(b.name))) fresh.set(plugin.name, plugin);

	// The new ones are in place before the old ones go: no moment without them.
	const old = loaded;
	loaded = fresh;
	plans.clear();
	forgetLookups();
	setPluginCards([...loaded.values()].map(cardOf));
	await Promise.all([...old.values()].map(plugin => plugin.worker.stop()));
	settle();

	const usable = plugins.filter(plugin => plugin.manifest).length;
	logger.info(`initAllPlugins - ${usable} plugins ready${usable < plugins.length ? `, ${plugins.length - usable} can't be used` : ""}`);
	return true;
};

/**
 * Reads the plugins of the server and of the owner's folder again, with fresh
 * workers. Also what "Reload plugins" does: a changed file takes effect here.
 */
const initAllPlugins = (): Promise<boolean> => {
	loading ??= loadAll().catch((error) => {
		logger.error(`initAllPlugins - Error loading the plugins: ${error}`);
		return false;
	}).finally(() => { loading = null; });
	return loading;
};

/**
 * The settings changed: who listens to what is worked out again on the next call.
 */
const refreshPlugins = (): void => {
	plans.clear();
	settle();
};

/** Stops every worker. For when the server stops. */
const stopPlugins = async (): Promise<void> => {
	await Promise.all([...loaded.values()].map(plugin => plugin.worker.stop()));
};

const entryOf = (host: string, name: string): { enabled?: unknown; order?: unknown; onError?: unknown; settings?: unknown } => {
	const entry = getConfig(host, ["plugins", "list", name]);
	return entry && typeof entry == "object" ? entry : {};
};

const orderOf = (entry: { order?: unknown }, manifest: PluginManifest | null): number => {
	const own = entry.order === "" || entry.order == null ? NaN : Number(entry.order);
	return Number.isFinite(own) ? own : manifest?.order ?? 100;
};

const onErrorOf = (entry: { onError?: unknown }, manifest: PluginManifest | null): PluginOnError =>
	entry.onError == "allow" ? "allow" : entry.onError == "refuse" ? "refuse" : manifest?.onError || "refuse";

const envOf = (host: string, manifest: PluginManifest, entry: { settings?: unknown }): PluginEnv => Object.freeze({
	domain: domainOf(host),
	host: (host || "").toLowerCase(),
	server: Object.freeze({ pubkey: String(getConfig(host, ["server", "pubkey"]) || "") }),
	settings: resolveSettings(manifest.settings, entry.settings),
});

const planFor = (host: string, hook: PluginHook): Step[] => {
	const key = `${hook}|${host}`;
	const known = plans.get(key);
	if (known) return known;

	const steps: Step[] = [];
	if (isModuleEnabled("plugins", host)) {
		for (const plugin of loaded.values()) {
			const entry = entryOf(host, plugin.name);
			if (entry.enabled !== true) continue;
			const manifest = plugin.manifest;
			const base = { plugin, onError: onErrorOf(entry, manifest), order: orderOf(entry, manifest) };
			// Switched on and can't be loaded: what it would have checked is unknown, so
			// it stands in every check and fails there. Content doesn't pass unnoticed.
			if (!manifest) {
				if (isBefore(hook) && !plugin.missing) steps.push({ ...base, env: NO_ENV, kinds: null, timeout: 0 });
				continue;
			}
			if (!manifest.hooks.includes(hook)) continue;
			steps.push({
				...base,
				env: envOf(host, manifest, entry),
				kinds: manifest.kinds.length > 0 ? new Set(manifest.kinds) : null,
				timeout: isBefore(hook) ? manifest.timeout : Math.max(manifest.timeout, AFTER_MS),
			});
		}
		steps.sort((a, b) => a.order - b.order || a.plugin.name.localeCompare(b.plugin.name));
	}

	// The key carries the host as it came.
	if (plans.size >= 2000) plans.clear();
	plans.set(key, steps);
	return steps;
};

const noteFailure = (plugin: Loaded, hook: PluginHook, error: unknown): void => {
	const message = cleanText(error instanceof Error ? error.message : String(error), 300);
	if (error instanceof PluginTimeout) plugin.timeouts++;
	else plugin.errors++;
	plugin.lastErrors.unshift({ at: Math.floor(Date.now() / 1000), hook, message });
	plugin.lastErrors.length = Math.min(plugin.lastErrors.length, 5);
	plugin.failures++;
	if (plugin.failures >= MAX_FAILURES) {
		// Once, when it happens: while paused nothing calls it.
		if (plugin.pausedUntil == 0) logger.error(`runPlugin - Plugin ${plugin.name} failed ${plugin.failures} times in a row and is paused. Last: ${message}`);
		plugin.pausedUntil = Date.now() + PAUSE_MS;
	} else {
		logger.warn(`runPlugin - Plugin ${plugin.name} failed on ${hook}: ${message}`);
	}
};

// The turn goes to whoever waits for it, if somebody does.
const release = (plugin: Loaded): void => {
	const next = plugin.waiting.shift();
	if (next) next();
	else plugin.active--;
};

// One call of one plugin. Never throws: a failure is an answer too.
const runPlugin = async (step: Step, hook: PluginHook, data: object): Promise<{ ok: boolean; value?: unknown }> => {
	const plugin = step.plugin;
	if (!plugin.manifest) return { ok: false };
	if (plugin.pausedUntil > Date.now()) return { ok: false };
	if (plugin.active >= MAX_ACTIVE) {
		if (plugin.waiting.length >= MAX_WAITING) { plugin.dropped++; return { ok: false }; }
		await new Promise<void>(resolve => plugin.waiting.push(resolve));
		// Paused while this one waited its turn.
		if (plugin.pausedUntil > Date.now()) { release(plugin); return { ok: false }; }
	} else {
		plugin.active++;
	}
	// The pause is over: this call tries, the ones beside it keep failing fast until it is known how it goes.
	if (plugin.pausedUntil != 0) plugin.pausedUntil = Date.now() + PAUSE_MS;

	const start = performance.now();
	try {
		const value = await plugin.worker.call(hook, data, step.env, false, step.timeout);
		plugin.failures = 0;
		plugin.pausedUntil = 0;
		return { ok: true, value };
	} catch (error) {
		noteFailure(plugin, hook, error);
		return { ok: false };
	} finally {
		plugin.calls++;
		plugin.totalMs += performance.now() - start;
		release(plugin);
	}
};

const listens = (step: Step, data: object): boolean => {
	if (!step.kinds) return true;
	const kind = (data as { event?: { kind?: unknown } }).event?.kind;
	return typeof kind != "number" || step.kinds.has(kind);
};

const askSteps = async (steps: Step[], hook: PluginHook, data: object): Promise<PluginVerdict> => {
	for (const step of steps) {
		if (!listens(step, data)) continue;
		const result = await runPlugin(step, hook, data);
		if (!result.ok) {
			if (step.onError == "allow") continue;
			return { allowed: false, reason: FAILED_REASON, failed: true };
		}
		const answer = readAnswer(result.value);
		if (answer.allowed) continue;
		step.plugin.refused++;
		logger.debug(`askPlugins - Plugin ${step.plugin.name} refused on ${hook}: ${answer.reason}`);
		return { allowed: false, reason: answer.reason || NO_REASON, failed: false };
	}
	return PASS;
};

/**
 * Asks the plugins that check something whether it can go on, in their order.
 * The first no is the answer. Costs nothing when no plugin listens.
 * @param hook - "upload.before", "event.before" or "register.before".
 * @param host - The host of the request: plugins and their settings are per domain.
 * @param data - What is being checked. It is copied to each plugin.
 * @returns Whether it can go on, and the reason for whoever sent it when it can't.
 */
const askPlugins = (hook: PluginHook, host: string, data: object): Promise<PluginVerdict> => {
	const steps = planFor(host, hook);
	return steps.length == 0 ? passing : askSteps(steps, hook, data);
};

const pump = (plugin: Loaded): void => {
	while (plugin.telling < TELL_AT_ONCE && plugin.queue.length > 0) {
		const job = plugin.queue.shift() as Job;
		plugin.telling++;
		runPlugin(job.step, job.hook, job.data).finally(() => {
			plugin.telling--;
			pump(plugin);
		});
	}
};

/**
 * Tells the plugins something happened. It returns at once: they are told in the
 * background, and what they do or fail to do never reaches the request.
 * @param hook - "upload.after", "event.after", "register.after" or "report.after".
 * @param host - The host of the request.
 * @param data - What happened.
 */
const tellPlugins = (hook: PluginHook, host: string, data: object): void => {
	const steps = planFor(host, hook);
	for (const step of steps) {
		if (!listens(step, data)) continue;
		const plugin = step.plugin;
		// Too much waiting: the newest is left out, the server's memory is not the plugin's queue.
		if (plugin.queue.length >= MAX_QUEUE) { plugin.dropped++; continue; }
		plugin.queue.push({ step, hook, data });
		pump(plugin);
	}
};

/**
 * The plugins there are, with how each is doing.
 * @param tenant - The domain whose switches and order are told. "" for the global ones.
 */
const listPlugins = async (tenant: string): Promise<PluginInfo[]> => {
	if (loaded.size == 0) await initAllPlugins();
	const now = Date.now();
	return [...loaded.values()].map((plugin) => {
		const manifest = plugin.manifest;
		const entry = entryOf(tenant, plugin.name);
		const enabled = entry.enabled === true;
		const paused = plugin.pausedUntil > now;
		return {
			name: plugin.name,
			title: manifest?.name || plugin.name,
			description: manifest?.description || "",
			version: manifest?.version || "",
			author: manifest?.author || "",
			source: plugin.source,
			legacy: manifest?.legacy == true,
			hooks: manifest?.hooks || [],
			permissions: manifest?.permissions || [],
			enabled,
			order: orderOf(entry, manifest),
			onError: onErrorOf(entry, manifest),
			state: !manifest ? "broken" as const : paused ? "paused" as const : enabled ? "ready" as const : "off" as const,
			problems: plugin.problems,
			pausedFor: paused ? Math.ceil((plugin.pausedUntil - now) / 1000) : 0,
			calls: plugin.calls,
			refused: plugin.refused,
			errors: plugin.errors,
			timeouts: plugin.timeouts,
			dropped: plugin.dropped,
			restarts: plugin.worker.restarts,
			averageMs: plugin.calls > 0 ? Math.round(plugin.totalMs / plugin.calls * 10) / 10 : 0,
			lastErrors: plugin.lastErrors,
			module: (manifest?.hooks || []).join(", "),
		};
	}).sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
};

const ZEROS = "0".repeat(64);

const sampleOf = (hook: PluginHook, manifest: PluginManifest, env: PluginEnv, who: { pubkey: string; ip: string }, given: PluginTestWith): object => {
	const country = given.country ? { country: given.country } : {};
	const now = Math.floor(Date.now() / 1000);
	const file = { pubkey: who.pubkey, ip: who.ip, filename: `test.${(given.mime || "image/png").split("/")[1]}`, mime: given.mime || "image/png", size: given.size ?? 123456, hash: ZEROS, ...country };
	if (hook == "upload.before") return file;
	if (hook == "upload.after") return { ...file, url: `https://${env.domain || "example.com"}/${ZEROS}.png` };
	if (hook == "event.before" || hook == "event.after") {
		return { pubkey: who.pubkey, ip: who.ip, event: { id: ZEROS, pubkey: who.pubkey, created_at: now, kind: manifest.kinds[0] ?? 1, tags: [], content: given.note ?? "A test note from the settings of the server", sig: ZEROS + ZEROS }, ...country };
	}
	if (hook == "report.after") return { pubkey: who.pubkey, ip: who.ip, hashes: [ZEROS], type: "other", content: "A test report from the settings of the server" };
	return { pubkey: who.pubkey, ip: who.ip, username: "test", domain: env.domain, active: true, ...country };
};

/**
 * Runs every hook of a plugin once with made-up data, with the settings it has
 * in a domain. The plugin is told it is a test (ctx.dryRun), and nothing is counted.
 * @param name - The plugin.
 * @param host - The domain whose settings it runs with.
 * @param who - The pubkey and the IP of whoever tests: what the plugin gets as the sender.
 * @param given - What to try it with instead of the usual, and settings not saved yet over the stored ones.
 * @returns How each hook went, or null when there is no such plugin or it can't be loaded.
 */
const testPlugin = async (name: string, host: string, who: { pubkey: string; ip: string }, given: PluginTestWith & { settings?: { [key: string]: unknown } } = {}): Promise<PluginTestResult[] | null> => {
	const plugin = loaded.get(name);
	const manifest = plugin?.manifest;
	if (!plugin || !manifest) return null;

	const stored = entryOf(host, name).settings;
	const env = envOf(host, manifest, { settings: { ...(stored && typeof stored == "object" ? stored : {}), ...given.settings } });
	const sender = given.stranger ? { ...who, pubkey: crypto.randomBytes(32).toString("hex") } : who;
	const results: PluginTestResult[] = [];
	plugin.testing++;
	for (const hook of HOOK_ORDER.filter(item => manifest.hooks.includes(item))) {
		const start = performance.now();
		let outcome: PluginTestResult["outcome"] = "done";
		let reason = "";
		let note = "";
		try {
			const value = await plugin.worker.call(hook, sampleOf(hook, manifest, env, sender, given), env, true, isBefore(hook) ? manifest.timeout : Math.max(manifest.timeout, AFTER_MS));
			if (isBefore(hook)) {
				const answer = readAnswer(value);
				outcome = answer.allowed ? "pass" : "refuse";
				reason = answer.allowed ? "" : answer.reason || NO_REASON;
				note = answer.note || "";
			}
		} catch (error) {
			outcome = "error";
			reason = cleanText(error instanceof Error ? error.message : String(error), 300);
		}
		results.push({ hook, outcome, reason, note, ms: Math.round((performance.now() - start) * 10) / 10 });
	}
	plugin.testing--;
	settle();
	return results;
};

export { initAllPlugins, refreshPlugins, stopPlugins, listPlugins, askPlugins, tellPlugins, testPlugin, tryFile, isBuiltin, isUsed };
