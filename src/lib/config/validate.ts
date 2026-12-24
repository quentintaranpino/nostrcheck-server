import { parseHex } from "../frontend/theme.js";

/**
 * Whether a value can take the place of the one the config holds. The settings
 * page checks before sending; this is for whatever arrives without it.
 * @param name - Dotted path of the setting.
 * @param current - The value in the global config.
 * @param value - The new one.
 * @returns Why not, "" when it can.
 */
const settingProblem = (name: string, current: unknown, value: unknown): string => {
    if (typeof current == "number") {
        // Numbers can come as text: the readers convert them.
        const text = typeof value == "number" || typeof value == "string" ? String(value).trim() : "";
        if (text == "" || !Number.isFinite(Number(text))) return "It has to be a number";
    }
    if (typeof current == "boolean" && typeof value != "boolean") return "It has to be on or off";
    if (name == "appearance.accentColor" && value != "" && (typeof value != "string" || !parseHex(value))) return "It has to be a hex color, like #a575ff";
    return "";
};

export { settingProblem };
