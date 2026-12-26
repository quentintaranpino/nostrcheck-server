// The admin area's own navigation: the sections of /settings, grouped the way
// the side bar lists them. The dashboard's sections are in dashboard.ts.
// Kept free of project imports so templates, routes and scripts can share it.

interface AdminSection {
	slug: string;
	label: string;
	group: string;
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
	// A word next to the label, e.g. "old page".
	note?: string;
}

interface AdminNavGroup {
	label: string;
	items: AdminNavItem[];
}

const settingsSections: AdminSection[] = [
	{ slug: "server", label: "Server", group: "Instance" },
	{ slug: "modules", label: "Modules", group: "Instance" },
	{ slug: "database", label: "Database", group: "Instance" },
	{ slug: "logging", label: "Logging", group: "Instance" },
	{ slug: "legal", label: "Legal", group: "Instance" },
	{ slug: "appearance", label: "Appearance", group: "Site" },
	{ slug: "pages", label: "Pages", group: "Site" },
	{ slug: "register", label: "Register", group: "Services", module: "register" },
	{ slug: "media", label: "Files", group: "Services", module: "media" },
	{ slug: "storage", label: "Storage", group: "Services", module: "media" },
	{ slug: "relay", label: "Relay", group: "Services", module: "relay" },
	{ slug: "payments", label: "Payments", group: "Services", module: "payments" },
	{ slug: "plugins", label: "Plugins", group: "Services", module: "plugins" },
	{ slug: "security", label: "Security", group: "Safety", module: "security" },
	{ slug: "notifications", label: "Notifications", group: "Safety" },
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
 * Builds the side bar of the settings area.
 * @param current - Slug of the section being shown.
 * @param availableModules - server.availableModules of the global config, to mark sections whose module is off.
 * @param domain - Tenant being edited, or null for the global settings. Every link keeps it.
 * @returns The groups in display order, each with its links.
 */
const settingsNav = (current: string, availableModules: { [name: string]: { enabled?: boolean } }, domain: string | null): AdminNavGroup[] => {

	const groups: AdminNavGroup[] = [];
	const query = domain ? `?domain=${encodeURIComponent(domain)}` : "";

	for (const section of settingsSections) {
		let group = groups.find(g => g.label == section.group);
		if (!group) {
			group = { label: section.group, items: [] };
			groups.push(group);
		}
		group.items.push({
			...section,
			href: `/settings/${section.slug}${query}`,
			current: section.slug == current,
			off: section.module != undefined && !(availableModules?.[section.module]?.enabled),
		});
	}

	return groups;
};

export { settingsSections, defaultSettingsSection, getSettingsSection, settingsNav };
export type { AdminSection, AdminNavItem, AdminNavGroup };
