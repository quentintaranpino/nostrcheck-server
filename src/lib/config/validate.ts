import { parseHex } from "../frontend/theme.js";
import type { Setting } from "../frontend/settings/types.js";

/**
 * Whether a setting can take a value. The page checks before sending; this is
 * for whatever arrives without it.
 * @param setting - Its definition (lib/frontend/settings).
 * @param value - The new value.
 * @returns Why not, "" when it can.
 */
const settingProblem = (setting: Setting, value: unknown): string => {

	if (setting.type == "fixed") return "This is set in the config file of the server";
	if (setting.type == "file") return "This needs a file";
	if (setting.type == "checkbox") return typeof value == "boolean" ? "" : "It has to be on or off";
	if (setting.type == "order") {
		const known = (setting.options || []).map(option => option.value);
		return Array.isArray(value) && value.every((item, at) => known.includes(item) && value.indexOf(item) == at) ? "" : "It has to be a list of the options";
	}
	if (setting.type == "list") {
		if (!Array.isArray(value) || !value.every(item => typeof item == "string")) return "It has to be a list";
		if (setting.max !== undefined && value.length > setting.max) return `${setting.max} at most`;
		const { pattern } = setting;
		return !pattern || value.every(item => new RegExp(`^(?:${pattern})$`).test(item)) ? "" : setting.rule || "One of them is not in the right format";
	}

	if (setting.type == "number") {
		if (value === "" && setting.required === false) return "";
		if (typeof value != "number" || !Number.isFinite(value)) return "It has to be a number";
		if (value < (setting.min ?? 0)) return `The smallest value is ${setting.min ?? 0}`;
		if (setting.max !== undefined && value > setting.max) return `The largest value is ${setting.max}`;
		return "";
	}

	if (typeof value != "string") return "It has to be text";
	if (setting.options) return setting.options.some(option => option.value == value) ? "" : "It has to be one of the options";
	if (setting.required && value.trim() == "") return "It can't be empty";
	if (setting.type == "color") return value == "" || parseHex(value) ? "" : "It has to be a hex color, like #a575ff";
	if (setting.pattern && !new RegExp(`^(?:${setting.pattern})$`).test(value)) return setting.rule || "It is not in the right format";
	return "";
};

/**
 * A value in the type the config holds it in: a number typed in a form, or saved
 * as text by an old version, becomes a number, and a list typed with commas an array.
 * @param setting - Its definition.
 * @param value - The value as it came.
 * @returns The value to check and store.
 */
const settingValue = (setting: Setting, value: any): any => {
	if (setting.type == "number" && typeof value == "string" && value.trim() != "" && Number.isFinite(Number(value))) return Number(value);
	if ((setting.type == "list" || setting.type == "order") && typeof value == "string") return value.split(",").map(item => item.trim()).filter(item => item != "");
	return value;
};

export { settingProblem, settingValue };
