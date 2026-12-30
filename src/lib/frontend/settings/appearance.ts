import { appearanceFields } from "../appearance-fields.js";
import type { AppearanceField } from "../appearance-fields.js";
import type { Setting, SettingGroup, SettingSection } from "./types.js";

// Size of the picture in use on the settings page.
const SIZES: { [key: string]: [number, number] } = { "appearance.site.icon": [64, 64], "appearance.home.cover": [240, 160] };
// Seen better than told: these are drawn, one card for each option.
const DRAWN = ["appearance.theme", "appearance.fonts", "appearance.homeCover", "appearance.homeBlockLayout", "appearance.galleryLayout", "appearance.relayLayout", "appearance.directoryLayout"];

const toSetting = (field: AppearanceField): Setting => {
	const [width, height] = SIZES[field.key] || [180, 61];
	return {
		key: field.key,
		type: field.type == "switch" ? "checkbox" : field.type,
		label: field.label,
		help: field.help,
		placeholder: field.placeholder,
		options: field.options,
		cards: DRAWN.includes(field.key),
		accept: field.accept,
		when: field.when,
		nothing: field.nothing,
		...(field.key == "appearance.homeBlockText" ? { layout: "appearance.homeBlockLayout" } : {}),
		...(field.preview ? { preview: { src: field.preview, width, height, dark: field.previewDark } } : {}),
	};
};

// The fields, their options and the themes are in lib/frontend/appearance-fields.ts.
const groups: SettingGroup[] = [];
for (const field of appearanceFields) {
	let group = groups.find(item => item.label == field.group);
	if (!group) groups.push(group = { label: field.group, fields: [] });
	group.fields.push(toSetting(field));
}

// Opened from its row in the order of the home page.
Object.assign(groups.find(group => group.label == "Custom block") as SettingGroup, { id: "custom-block", dialog: true });

// The first one says it with its first field.
delete groups[0].label;

const appearance: SettingSection = { groups };

export { appearance };
