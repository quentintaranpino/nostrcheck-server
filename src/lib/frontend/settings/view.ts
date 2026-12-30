// From the definition of the settings to what the templates print. All the
// decisions are taken here, so the templates only write markup.
import { isOn } from "../../config/modules.js";
import { settingsSections } from "../admin.js";
import { sectionDocs, settingDocs } from "./docs.js";
import { allGroups, sectionOf } from "./index.js";
import { SNIPPETS, snippetValues } from "./snippets.js";
import type { Setting, SettingGroup, SettingNote, SettingOption } from "./types.js";
import { conditionsFor, failing } from "./when.js";
import { inWords } from "./words.js";

interface SettingsContext {
	// The domain being edited, null for the global settings.
	domain: string | null;
	config: any;
	// Value of a key in the scope being edited, and whether the domain holds its own.
	read: (key: string) => unknown;
	own: (key: string) => boolean;
	// Goes in the address of the pictures: they are cached for hours under a fixed name.
	picturesVersion?: string;
	// Whether the scope being edited uploaded its own picture for a key.
	uploaded?: (key: string) => boolean;
	// The files that are stored, in words, for the notes that name them. "" without any.
	files?: string;
}

interface FieldView extends Setting {
	// Where the documentation explains it.
	docs: string;
	helpId: string;
	// Text of the value, "true" / "false" for a switch. Always empty for a secret.
	value: string;
	globalValue: string;
	options: SettingOption[];
	locked: boolean;
	// Whether it can follow the global value, and whether it does now.
	inheritable: boolean;
	overridden: boolean;
	own: boolean;
	// A secret: whether there is one stored, here and in the global settings.
	stored: boolean;
	globalStored: boolean;
	// A picture: whether the one in use was uploaded here.
	uploaded: boolean;
	hidden: boolean;
	// When its note is there, and whether it is not now.
	noteConditions: string;
	noteHidden: boolean;
	conditions: string;
	needed: boolean;
	// What the value means (words.ts).
	words: string;
}

interface GroupView extends Omit<SettingGroup, "fields"> {
	fields: FieldView[];
	// Only in the group that lists them.
	snippets?: { path: string; label: string; value: string }[];
	hidden: boolean;
	conditions: string;
}

interface SectionView {
	slug: string;
	label: string;
	help: string;
	docs: string;
	note: SettingNote | null;
	// Its module is off.
	off: boolean;
	jump: { id: string; label: string }[];
	groups: GroupView[];
}

const text = (value: unknown): string => value == null ? "" : Array.isArray(value) ? value.join(", ") : String(value);

// A switch reads "true" and "false"; configs of old versions hold them as text or numbers too.
const shown = (setting: Setting, value: unknown): string => {
	if (setting.scale && value != null && value !== "" && Number.isFinite(Number(value))) return String(Number((Number(value) / setting.scale).toFixed(3)));
	return setting.type == "checkbox" ? String([true, "true", 1, "1"].includes(value as string)) : text(value);
};

const pathValue = (config: any, key: string): unknown => key.split(".").reduce((at, part) => at?.[part], config);

const fieldView = (setting: Setting, conditions: string, hidden: boolean, context: SettingsContext, snippets: { [path: string]: string }): Omit<FieldView, "noteConditions" | "noteHidden"> => {
	const secret = setting.type == "password";
	const global = pathValue(context.config, setting.key) ?? setting.fallback;
	const stored = setting.global ? undefined : context.read(setting.key);
	const value = shown(setting, stored === undefined ? global : stored);
	const globalValue = shown(setting, global);
	const inheritable = context.domain != null && !setting.global;
	const own = inheritable && setting.type != "file" && context.own(setting.key);

	// A stored value the list doesn't have stays selectable, or opening the page would change it.
	const options = (setting.options || []).slice();
	if ((setting.type == "select" || setting.type == "choice") && !options.some(option => option.value == value)) {
		options.unshift({ value, label: value == "" ? "Not set" : `${value} (current)` });
	}

	const query = [inheritable ? `domain=${encodeURIComponent(context.domain as string)}` : "", (context.picturesVersion || "").replace(/^\?/, "")].filter(Boolean).join("&");
	return {
		...setting,
		...(setting.scale && setting.min !== undefined ? { min: setting.min / setting.scale } : {}),
		...(setting.scale && setting.max !== undefined ? { max: setting.max / setting.scale } : {}),
		docs: settingDocs(setting.key),
		helpId: setting.help ? `help-${setting.key}` : "",
		value: secret ? "" : value,
		globalValue: secret ? "" : globalValue,
		options,
		...(setting.preview ? { preview: { ...setting.preview, src: setting.preview.src + (query ? `?${query}` : "") } } : {}),
		// Without files there is nothing to warn about.
		...(setting.note?.text.includes("{files}") ? { note: context.files ? { ...setting.note, text: setting.note.text.replace("{files}", context.files) } : undefined } : {}),
		locked: context.domain != null && setting.global == true,
		inheritable,
		own,
		overridden: own || (inheritable && value != globalValue),
		stored: secret && value != "",
		globalStored: secret && globalValue != "",
		uploaded: setting.type == "file" && context.uploaded?.(setting.key) == true,
		hidden,
		conditions,
		needed: setting.type == "number" ? setting.required !== false : setting.required == true,
		words: secret ? "" : inWords(setting.reads, value, snippets),
	};
};

/**
 * Every section of the settings page, ready to print.
 * @param context - The config, and the domain being edited.
 * @returns The sections in the order of the side bar.
 */
const settingsView = (context: SettingsContext): SectionView[] => {

	const groups = allGroups(context.config);
	const fields = new Map(groups.flatMap(group => group.fields).map(field => [field.key, field]));
	const read = (key: string): string => {
		const field = fields.get(key);
		if (!field) return "";
		const value = field.global ? undefined : context.read(key);
		return shown(field, value === undefined ? pathValue(context.config, key) ?? field.fallback : value);
	};

	const snippets = snippetValues(path => context.read(path) ?? pathValue(context.config, path));

	return settingsSections.map(entry => {
		const section = sectionOf(entry.slug, context.config);
		return {
			slug: entry.slug,
			label: entry.label,
			help: section.help || "",
			docs: sectionDocs(entry.slug),
			note: section.note || null,
			// A section with the switch of its module says it by itself.
			off: entry.module != undefined && !isOn(context.config?.server?.availableModules, entry.module) && !section.groups.some(group => group.fields.some(field => field.key == `server.availableModules.${entry.module}.enabled`)),
			jump: section.jump ? section.groups.map(group => ({ id: group.id || "", label: group.label || "" })) : [],
			groups: section.groups.map(group => {
				const conditions = conditionsFor([group.when], groups);
				return {
					...group,
					...(group.partial == "snippets" ? { snippets: SNIPPETS.map(({ path, label }) => ({ path, label, value: snippets[path] || "" })) } : {}),
					hidden: failing(conditions, read) != null,
					conditions: conditions.length > 0 ? JSON.stringify(conditions) : "",
					fields: group.fields.map(field => {
						const all = conditionsFor([group.when, field.when], groups);
						const noted = conditionsFor([field.note?.when], groups);
						return {
							...fieldView(field, all.length > 0 ? JSON.stringify(all) : "", failing(all, read) != null, context, snippets),
							noteConditions: noted.length > 0 ? JSON.stringify(noted) : "",
							noteHidden: failing(noted, read) != null,
						};
					}),
				};
			}),
		};
	});
};

export { settingsView };
export type { SettingsContext, SectionView, GroupView, FieldView };
