// Every setting of /settings, by section. To add one: a line in the file of its
// section, and its default in interfaces/config.ts. Nothing else.
import type { SectionDefinition, Setting, SettingGroup, SettingSection } from "./types.js";
import { server } from "./server.js";
import { modules } from "./modules.js";
import { database } from "./database.js";
import { backups } from "./backups.js";
import { logging } from "./logging.js";
import { legal } from "./legal.js";
import { appearance } from "./appearance.js";
import { pages } from "./pages.js";
import { addresses } from "./addresses.js";
import { register } from "./register.js";
import { media } from "./media.js";
import { storage } from "./storage.js";
import { relay } from "./relay.js";
import { payments } from "./payments.js";
import { plugins } from "./plugins.js";
import { security } from "./security.js";
import { notifications } from "./notifications.js";

// By the slug of the section in lib/frontend/admin.ts.
const definitions: { [slug: string]: SectionDefinition } = {
	server, modules, database, backups, logging, legal, appearance, pages, addresses, register, media, storage, relay, payments, plugins, security, notifications,
};

/**
 * A section with its fields, for the config of this server.
 * @param slug - Slug of the section.
 * @param config - The global config: the modules and the pages come from it.
 */
const sectionOf = (slug: string, config: any): SettingSection => {
	const definition = definitions[slug];
	return typeof definition == "function" ? definition(config) : definition || { groups: [] };
};

/** Every group of every section. */
const allGroups = (config: any): SettingGroup[] => Object.keys(definitions).flatMap(slug => sectionOf(slug, config).groups);

/**
 * Finds a setting by its dotted path.
 * @param key - The path, as updateSettings receives it.
 * @param config - The global config.
 * @returns The setting, or null when there is none: nothing else can be saved from the web.
 */
const findSetting = (key: string, config: any): Setting | null => {
	return allGroups(config).flatMap(group => group.fields).find(field => field.key == key) || null;
};

export { definitions, sectionOf, allGroups, findSetting };
