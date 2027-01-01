// The admin area's own navigation: the sections of /settings, grouped the way
// the side bar lists them. The dashboard's sections are in dashboard.ts.
// Nothing here touches the server, so templates, routes and scripts can share it.

import { isOn } from "../config/modules.js";

interface AdminSection {
	slug: string;
	label: string;
	group: string;
	// Name in client/icons.svg.
	icon: string;
	// Module whose settings these are. The section stays reachable with the
	// module off, it just says so.
	module?: string;
}

interface AdminNavItem extends AdminSection {
	href: string;
	current: boolean;
	off: boolean;
	// How many things wait there for the admin.
	count?: number;
}

const settingsSections: AdminSection[] = [
	{ slug: "server", label: "Server", group: "Instance", icon: "server" },
	{ slug: "modules", label: "Modules", group: "Instance", icon: "grid" },
	{ slug: "database", label: "Database", group: "Instance", icon: "database" },
	{ slug: "backups", label: "Backups", group: "Instance", icon: "save" },
	{ slug: "logging", label: "Logging", group: "Instance", icon: "list" },
	{ slug: "legal", label: "Legal", group: "Instance", icon: "scale" },
	{ slug: "appearance", label: "Appearance", group: "Site", icon: "brush" },
	{ slug: "pages", label: "Pages", group: "Site", icon: "layout" },
	{ slug: "addresses", label: "Addresses", group: "Services", icon: "at", module: "nostraddress" },
	{ slug: "register", label: "Register", group: "Services", icon: "user-plus", module: "register" },
	{ slug: "media", label: "Files", group: "Services", icon: "image", module: "media" },
	{ slug: "storage", label: "Storage", group: "Services", icon: "disk", module: "media" },
	{ slug: "relay", label: "Relay", group: "Services", icon: "relay", module: "relay" },
	{ slug: "payments", label: "Payments", group: "Services", icon: "card", module: "payments" },
	{ slug: "plugins", label: "Plugins", group: "Services", icon: "plug", module: "plugins" },
	{ slug: "security", label: "Security", group: "Safety", icon: "shield", module: "security" },
	{ slug: "notifications", label: "Notifications", group: "Safety", icon: "bell" },
];

const defaultSettingsSection = "server";

/**
 * Finds a settings section by the last part of its URL.
 * @param slug - Section name as it comes in /settings/<slug>.
 * @returns The section, or null when there is none with that name.
 */
const getSettingsSection = (slug: string): AdminSection | null => {
	return settingsSections.find(section => section.slug == slug) || null;
};

/**
 * Builds the side menu of the settings area.
 * @param current - Slug of the section being shown.
 * @param availableModules - server.availableModules of the global config, to mark sections whose module is off.
 * @param domain - Tenant being edited, or null for the global settings. Every link keeps it.
 * @returns The entries in order (layout/side-menu.ejs).
 */
const settingsNav = (current: string, availableModules: { [name: string]: { enabled?: boolean } }, domain: string | null): AdminNavItem[] => {
	const query = domain ? `?domain=${encodeURIComponent(domain)}` : "";
	return settingsSections.map(section => ({
		...section,
		href: `/settings/${section.slug}${query}`,
		current: section.slug == current,
		off: section.module != undefined && !isOn(availableModules, section.module),
	}));
};

export { settingsSections, defaultSettingsSection, getSettingsSection, settingsNav };
export type { AdminSection, AdminNavItem };
