// What a plugin says about itself, checked before anything of it is used or shown.
// It arrives from the worker as plain data and nothing in it is trusted.
import { pluginHooks, pluginPermissions, pluginTries } from "../../interfaces/plugins.js";
import type { PluginHook, PluginManifest, PluginPermission, PluginSetting, PluginSettingType, PluginTry } from "../../interfaces/plugins.js";

const NAME = /^[A-Za-z0-9_-]{1,60}$/;
const SETTING_KEY = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const SETTING_TYPES: PluginSettingType[] = ["text", "number", "switch", "choice", "list", "secret"];
const MAX_SETTINGS = 24;
const MAX_REASON = 200;
const DEFAULT_TIMEOUT = 5000;

/**
 * One line of text somebody else wrote, safe to print: no control characters, cut.
 * @param value - Whatever came.
 * @param max - Longest it can be.
 */
const cleanText = (value: unknown, max: number): string => {
	if (typeof value != "string" && typeof value != "number") return "";
	// eslint-disable-next-line no-control-regex
	const text = String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
	return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

// A text in paragraphs: as a list, or with an empty line between them.
const toParagraphs = (value: unknown): string[] => {
	const parts = Array.isArray(value) ? value : typeof value == "string" ? value.split(/\n\s*\n/) : [];
	return parts.slice(0, 8).map(part => cleanText(part, 600)).filter(part => part != "");
};

const toList = (value: unknown): string[] => {
	const items = Array.isArray(value) ? value : typeof value == "string" ? value.split(",") : [];
	return items.map(item => cleanText(item, 200)).filter(item => item != "");
};

const typeDefault = (type: PluginSettingType): string | number | boolean | string[] =>
	type == "number" ? 0 : type == "switch" ? false : type == "list" ? [] : "";

/**
 * A value in the type its setting has.
 * @param setting - The setting of the manifest.
 * @param value - What the config holds, or nothing.
 */
const settingValueOf = (setting: PluginSetting, value: unknown): string | number | boolean | string[] => {
	if (value === undefined || value === null) return setting.default;
	if (setting.type == "number") {
		const number = typeof value == "string" && value.trim() == "" ? NaN : Number(value);
		return Number.isFinite(number) ? number : setting.default;
	}
	if (setting.type == "switch") return [true, "true", 1, "1"].includes(value as string);
	if (setting.type == "list") return toList(value);
	if (setting.type == "choice") return setting.options.some(option => option.value == value) ? String(value) : setting.default;
	return typeof value == "string" || typeof value == "number" ? String(value) : setting.default;
};

/**
 * The settings a plugin runs with: what the config holds, and its defaults for the rest.
 * @param settings - The settings of the manifest.
 * @param stored - plugins.list.<name>.settings of the domain.
 */
const resolveSettings = (settings: PluginSetting[], stored: unknown): { [key: string]: unknown } => {
	const values: { [key: string]: unknown } = {};
	const held = stored && typeof stored == "object" ? stored as { [key: string]: unknown } : {};
	for (const setting of settings) values[setting.key] = settingValueOf(setting, Object.hasOwn(held, setting.key) ? held[setting.key] : undefined);
	return Object.freeze(values);
};

const readSetting = (raw: any, seen: Set<string>, problems: string[]): PluginSetting | null => {
	const key = typeof raw?.key == "string" ? raw.key : "";
	if (!SETTING_KEY.test(key)) { problems.push(`A setting has no valid key (letters, numbers and _, starting with a letter): ${cleanText(key, 40) || "empty"}`); return null; }
	if (seen.has(key)) { problems.push(`The setting ${key} is there twice`); return null; }
	seen.add(key);
	if (!SETTING_TYPES.includes(raw.type)) { problems.push(`The setting ${key} has an unknown type. It can be: ${SETTING_TYPES.join(", ")}`); return null; }

	const type = raw.type as PluginSettingType;
	const options = (Array.isArray(raw.options) ? raw.options : []).slice(0, 30)
		.map((option: any) => typeof option == "string" || typeof option == "number" ? { value: String(option), label: String(option) } : { value: option?.value, label: option?.label ?? option?.value })
		.map((option: any) => ({ value: cleanText(option.value, 60), label: cleanText(option.label, 60) }))
		.filter((option: { value: string }) => option.value != "");
	if (type == "choice" && options.length == 0) { problems.push(`The setting ${key} is a choice without options`); return null; }

	const setting: PluginSetting = {
		key, type, options: type == "choice" ? options : [],
		label: cleanText(raw.label, 60) || key,
		help: cleanText(raw.help, 200),
		placeholder: cleanText(raw.placeholder, 80),
		default: typeDefault(type),
	};
	if (type == "number") {
		if (Number.isFinite(raw.min)) setting.min = Number(raw.min);
		if (Number.isFinite(raw.max)) setting.max = Number(raw.max);
	}
	if (type == "choice") setting.default = options[0].value;
	// A secret has no default: it would be printed in the file for everybody.
	if (raw.default !== undefined && type != "secret") setting.default = settingValueOf(setting, raw.default);
	return setting;
};

/**
 * Checks what a plugin file says about itself.
 * @param raw - As the worker sent it.
 * @param file - Name of the file, without ".js".
 * @returns The manifest, or null with what is wrong in it, in words for whoever wrote it.
 */
const validateManifest = (raw: unknown, file: string): { manifest: PluginManifest | null; problems: string[] } => {
	const problems: string[] = [];
	if (!raw || typeof raw != "object" || Array.isArray(raw)) return { manifest: null, problems: ["It doesn't export a plugin. See plugins/README.md"] };
	const from = raw as { [key: string]: any };

	const hooks: PluginHook[] = [];
	for (const hook of Array.isArray(from.hooks) ? from.hooks.slice(0, 30) : []) {
		if (Object.hasOwn(pluginHooks, hook)) hooks.push(hook);
		else problems.push(`It listens to something that doesn't exist: ${cleanText(hook, 40)}. There are: ${Object.keys(pluginHooks).join(", ")}`);
	}
	if (hooks.length == 0 && problems.length == 0) problems.push("It has no hooks, so it would never run");

	const permissions: PluginPermission[] = [];
	for (const permission of Array.isArray(from.permissions) ? from.permissions.slice(0, 30) : []) {
		if (Object.hasOwn(pluginPermissions, permission)) permissions.push(permission);
		else problems.push(`It asks for a permission that doesn't exist: ${cleanText(permission, 40)}. There are: ${Object.keys(pluginPermissions).join(", ")}`);
	}

	const listed = Array.isArray(from.settings) ? from.settings : [];
	if (listed.length > MAX_SETTINGS) problems.push(`It has ${listed.length} settings, the most is ${MAX_SETTINGS}`);
	const seen = new Set<string>();
	const settings = listed.slice(0, MAX_SETTINGS).map((setting: unknown) => readSetting(setting, seen, problems)).filter((setting: PluginSetting | null): setting is PluginSetting => setting != null);

	const kinds: number[] = [];
	for (const kind of Array.isArray(from.kinds) ? from.kinds.slice(0, 200) : []) {
		if (Number.isInteger(kind) && kind >= 0 && kind <= 65535) kinds.push(kind);
		else problems.push(`A kind has to be a number from 0 to 65535: ${cleanText(String(kind), 20)}`);
	}

	if (problems.length > 0) return { manifest: null, problems: problems.slice(0, 8) };

	// Not said: who sends it, and what its checks look at.
	const tries: PluginTry[] = Array.isArray(from.testWith)
		? pluginTries.filter(item => from.testWith.includes(item))
		: pluginTries.filter(item => item == "who" || (item == "note" && hooks.includes("event.before")) || (item == "file" && hooks.includes("upload.before")));

	const timeout = Number(from.timeout);
	return {
		problems: [],
		manifest: {
			name: cleanText(from.name, 40) || file,
			description: cleanText(from.description, 300),
			about: toParagraphs(from.about),
			version: cleanText(from.version, 20),
			author: cleanText(from.author, 60),
			hooks: [...new Set(hooks)],
			kinds: [...new Set(kinds)],
			permissions: [...new Set(permissions)],
			settings,
			order: Number.isFinite(Number(from.order)) ? Number(from.order) : 100,
			onError: from.onError == "allow" ? "allow" : "refuse",
			timeout: Number.isFinite(timeout) && timeout > 0 ? Math.min(Math.max(Math.round(timeout), 100), 30000) : DEFAULT_TIMEOUT,
			legacy: from.legacy === true,
			tries,
		},
	};
};

/**
 * What a before hook answered, as a yes or a no with its reason.
 * Nothing and true pass. False refuses, and so does a sentence, which is the reason.
 * @param value - What the plugin returned.
 */
const readAnswer = (value: unknown): { allowed: boolean; reason: string; note?: string } => {
	if (value === undefined || value === null || value === true) return { allowed: true, reason: "" };
	if (typeof value == "string") return { allowed: false, reason: cleanText(value, MAX_REASON) };
	if (typeof value == "object") {
		const answer = value as { allow?: unknown; reason?: unknown; note?: unknown };
		const note = cleanText(answer.note, MAX_REASON);
		return { allowed: answer.allow === true, reason: answer.allow === true ? "" : cleanText(answer.reason, MAX_REASON), ...(note ? { note } : {}) };
	}
	return { allowed: false, reason: "" };
};

/** A reason as a sentence of its own: with its capital. */
const asSentence = (reason: string): string => reason.charAt(0).toUpperCase() + reason.slice(1);

/** A reason as the value of a header: what a header can't carry is left out. */
const headerText = (reason: string): string => reason.replace(/\u2026/g, "...").replace(/[^\x20-\x7e]/g, "?");

export { NAME, cleanText, resolveSettings, validateManifest, readAnswer, asSentence, headerText };
