// The plugins section is made from what each plugin says about itself: the
// server hands the cards over when it loads them (lib/plugins/core.ts), and
// their settings become settings like any other.
import type { SectionDefinition, Setting, SettingGroup, SettingNote, SettingType } from "./types.js";

interface PluginCardSetting {
	key: string;
	type: "text" | "number" | "switch" | "choice" | "list" | "secret";
	label: string;
	help: string;
	placeholder: string;
	default: unknown;
	options: { value: string; label: string }[];
	min?: number;
	max?: number;
}

interface PluginCard {
	// Name of the file, what the config knows it by.
	name: string;
	title: string;
	description: string;
	// What it does and asks for, a short phrase each.
	facts: string[];
	notes: SettingNote[];
	// Its file could be loaded.
	usable: boolean;
	// It has a check that can refuse.
	gates: boolean;
	order: number;
	onError: string;
	settings: PluginCardSetting[];
}

const TYPES: { [type: string]: SettingType } = { text: "text", number: "number", switch: "checkbox", choice: "select", list: "list", secret: "password" };

let cards: PluginCard[] = [];

/** The plugins there are, as the server loaded them. */
const setPluginCards = (list: PluginCard[]): void => { cards = list; };

const groupOf = (card: PluginCard): SettingGroup => {
	const base = `plugins.list.${card.name}`;
	const on = { key: `${base}.enabled`, is: true };
	// Named after the plugin: the changes bar lists the switches of several by their label.
	const fields: Setting[] = [{ key: `${base}.enabled`, type: "checkbox", label: card.title }];

	for (const setting of card.settings) {
		fields.push({
			key: `${base}.settings.${setting.key}`, type: TYPES[setting.type], label: setting.label, when: on, fallback: setting.default,
			...(setting.help ? { help: setting.help } : {}),
			...(setting.placeholder ? { placeholder: setting.placeholder } : {}),
			...(setting.type == "choice" ? { options: setting.options } : {}),
			...(setting.type == "number" ? { min: setting.min ?? 0, ...(setting.max !== undefined ? { max: setting.max } : {}) } : {}),
		});
	}
	if (card.gates) {
		fields.push({
			key: `${base}.onError`, type: "select", label: "If it fails", when: on, fallback: card.onError,
			help: "When it gives an error or doesn't answer in time.",
			options: [{ value: "refuse", label: "Refuse" }, { value: "allow", label: "Let through" }],
		});
	}
	fields.push({ key: `${base}.order`, type: "number", label: "Order", help: "The lowest runs first.", when: on, fallback: card.order });

	return {
		label: card.title, id: `plugin-${card.name}`, fields, partial: "plugin",
		...(card.description ? { help: card.description } : {}),
		about: { name: card.name, usable: card.usable, facts: card.facts, notes: card.notes },
	};
};

const plugins: SectionDefinition = () => ({
	help: "Checks and reactions of your own on uploads, relay events and registrations.",
	note: { tone: "warning", text: "A plugin is code running on this server. It runs apart, so it can't hang the server, but it can reach whatever the server can. Only install plugins you trust." },
	jump: cards.length > 3,
	groups: [{
		label: "Your own",
		id: "plugins-own",
		fields: [
			{ key: "plugins.path", type: "fixed", label: "Folder", global: true, help: "Put your plugins here. Updates leave them alone. Set in config/local.json." },
		],
		partial: "plugins",
	}, ...cards.map(groupOf)],
});

export { plugins, setPluginCards };
export type { PluginCard, PluginCardSetting };
