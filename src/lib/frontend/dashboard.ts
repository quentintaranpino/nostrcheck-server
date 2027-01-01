// The dashboard as data: its sections, and for each table the columns, the
// filters and the actions it offers. The page (dashboard.ejs) hands one of
// these to the "dashboard" island, which draws it against /admin/moduledata.
// Kept free of project imports so templates, routes and scripts can share it.

import type { AdminNavItem } from "./admin.js";

// How a cell reads. Anything that is a state says it in a word.
type DashCellKind =
	"text" | "long" | "mono" | "flag" | "count" | "sats" | "bytes" | "pubkey" | "profile" | "country" | "blob" | "bannedkey" | "file" | "time" | "utc" | "logdate" | "severity" |
	"accepted" | "blobactive" | "category" | "banorigin" | "bantype" | "reported" | "object" |
	"reportstate" | "auditevent" | "actor" | "source" | "change" | "record" | "notified" | "delivery" | "error";

interface DashColumn {
	field: string;
	label: string;
	kind: DashCellKind;
	// Can be changed from the edit dialog.
	editable: boolean;
	// Has to be filled in to add a row, and can't be emptied.
	required: boolean;
	// Only asked for when adding a row.
	adding: boolean;
	// Not shown until asked for in the columns menu.
	hidden: boolean;
	// Dropped on a narrow screen.
	narrow: boolean;
}

interface DashFilter {
	field: string;
	label: string;
	// A switch sends one value when on; a choice sends the option picked.
	value?: string;
	on?: boolean;
	options?: [string, string][];
	// Chosen somewhere else on the page, like the map: the table only shows it, to take it away.
	outside?: boolean;
}

interface DashChart {
	// Date column the rows are counted by (chartDates in lib/admin.ts).
	field: string;
	name: string;
	// Shorter, for the list of the overview.
	label: string;
}

interface DashTable {
	slug: string;
	// Name the write endpoints know the table by (moduleDataKeys).
	id: string;
	// Name /admin/moduledata knows it by.
	module: string;
	title: string;
	description: string;
	// One row, in words: "user", "file".
	object: string;
	// What an empty table says, when "No users yet" would not be right.
	empty?: string;
	columns: DashColumn[];
	actions: string[];
	filters: DashFilter[];
	chart: DashChart | null;
	// Milliseconds between refreshes while the table is on screen.
	poll: number;
}

// Where a figure comes from. "status", "relay" and "insights" are one request each for all
// their figures; a "count" is a query of its own, asked for every N beats. An "insights"
// field answers { value, sub, state, href } (lib/insights.ts).
type DashMetricSource =
	| { from: "status" | "relay" | "insights"; field: string }
	| { from: "count"; module: string; action: string; field: string; show: "total" | "both"; fieldLabel: string; every: number };

interface DashMetric {
	key: string;
	label: string;
	unit?: string;
	// A fixed line under the figure, for what the number does not cover.
	note?: string;
	// Section the figure links to from the overview, and whose page shows it on top.
	section?: string;
	// More sections that show it on top.
	also?: string[];
	// Column of the overview that lists it. The ones without are read there only to say when something is wrong.
	on?: string;
	source: DashMetricSource;
}

interface DashMetricGroup {
	label: string;
	// Module that has to be active; "" for always.
	module: string;
	metrics: DashMetric[];
}

interface DashTrend {
	module: string;
	section: string;
	chart: DashChart;
}

interface DashSection {
	slug: string;
	label: string;
	// Heads it in the side menu; "" for the ones about the whole server.
	group: string;
	icon: string;
	// Module that has to be active for the section to exist.
	module: string;
}

interface DashContext {
	// Names of the active modules of the host.
	modules: string[];
	// media.mediainspector.enabled
	inspector: boolean;
	// security.doubts.enabled
	doubts: boolean;
	// The relay answers from LMDB.
	lmdb: boolean;
}

const dashboardSections: DashSection[] = [
	// Not a table: charts drawn by the server (components/admin/visits.ejs).
	{ slug: "visits", label: "Visits", group: "", icon: "chart", module: "frontend" },
	{ slug: "payments", label: "Transactions", group: "", icon: "card", module: "payments" },
	{ slug: "logs", label: "Logs", group: "", icon: "list", module: "logger" },
	// Not a table: the copies of the server (lib/backup), drawn by the "backups" island.
	{ slug: "backups", label: "Backups", group: "", icon: "save", module: "frontend" },
	{ slug: "users", label: "Users", group: "People", icon: "users", module: "nostraddress" },
	// Not a table: the addresses in doubt (lib/doubts.ts), drawn by the "people" island.
	{ slug: "doubts", label: "Check people", group: "People", icon: "check-circle", module: "nostraddress" },
	{ slug: "invites", label: "Invites", group: "People", icon: "user-plus", module: "register" },
	{ slug: "domains", label: "Domains", group: "People", icon: "globe", module: "domains" },
	{ slug: "lightning", label: "Lightning redirects", group: "People", icon: "bolt", module: "lightning" },
	{ slug: "files", label: "Files", group: "Files", icon: "image", module: "media" },
	// Not a table: the queue of files to review, drawn by the "moderation" island.
	{ slug: "moderation", label: "Check files", group: "Files", icon: "check-circle", module: "media" },
	{ slug: "filetypes", label: "File types", group: "Files", icon: "file", module: "media" },
	{ slug: "reports", label: "Reports", group: "Files", icon: "flag", module: "media" },
	{ slug: "relay", label: "Events", group: "Relay", icon: "message", module: "relay" },
	{ slug: "connections", label: "Connections", group: "Relay", icon: "network", module: "relay" },
	// Not a table: charts drawn by the server (components/admin/usage.ejs).
	{ slug: "usage", label: "Usage", group: "Relay", icon: "chart", module: "relay" },
	{ slug: "security", label: "IP addresses", group: "Safety", icon: "shield", module: "security" },
	{ slug: "banned", label: "Banned", group: "Safety", icon: "ban", module: "security" },
	{ slug: "audit", label: "Audit log", group: "Safety", icon: "clipboard", module: "security" },
];

// Why a ban exists, as the dialog offers it. Mirrors banCategories in
// interfaces/admin.ts, which validates every request.
const dashboardBanCategories: { name: string; tone: string; description: string }[] = [
	{ name: "CSAM", tone: "danger", description: "Child sexual abuse material" },
	{ name: "ILLEGAL", tone: "danger", description: "Otherwise illegal content" },
	{ name: "VIOLENCE", tone: "warning", description: "Graphic violence or gore" },
	{ name: "QUESTIONABLE", tone: "", description: "Borderline, kept out of the public listings" },
	{ name: "SERVICE_ABUSE", tone: "", description: "Resource abuse: declared type that does not match the content, or the server used as hosting or a CDN" },
	{ name: "OTHER", tone: "", description: "Anything the categories above do not cover" },
];

const banTypeLabels: [string, string][] = [["mediafiles", "Media file"], ["registered", "User"], ["pubkeys", "Pubkey"], ["ips", "IP address"], ["events", "Event"]];

// How a column reads when its name in the database doesn't say it. The rest only get a capital.
const columnLabels: Record<string, string> = {
	nsfw: "NSFW", allowed: "Admin", pendingotc: "Pending code", ip: "IP", npub: "npub", hex: "Hex key", satoshi: "Price", date: "Date",
	transactionid: "Transaction", accountid: "Account", paymentrequest: "Invoice", paymenthash: "Payment hash",
	createdate: "Created", createddate: "Created", expirydate: "Expires", paiddate: "Paid on", inviteedate: "Used on", inviteeid: "Used by", originid: "Origin",
	mimetype: "Type", filesize: "Size", filename: "File", original_hash: "Original hash",
	original_mime: "Uploaded type", original_extension: "Uploaded extension", converted_mime: "Stored type", converted_extension: "Stored extension",
	lightningaddress: "Lightning address", firstseen: "First seen", lastseen: "Last seen", domainId: "Domain id", event_id: "Event id",
	isreported: "Reported", new_value: "New value", filehash: "File hash",
};
const columnLabel = (name: string): string => columnLabels[name] || name[0].toUpperCase() + name.slice(1);

// One column. Flags: e = editable, a = asked only when adding, r = required, h = hidden by default, n = dropped on a narrow screen.
const col = (field: string, kind: DashCellKind = "text", flags: string = "", label: string = ""): DashColumn => {
	return { field, label: columnLabel(label || field), kind, editable: flags.includes("e"), adding: flags.includes("a"), required: flags.includes("r"), hidden: flags.includes("h"), narrow: flags.includes("n") };
};

const unchecked = (on: boolean = false): DashFilter => ({ field: "checked", label: "Unchecked only", value: "!1", on });
const bannedOnly: DashFilter = { field: "banned", label: "Banned only", value: "1" };

/**
 * Builds the definition of a dashboard table for a host.
 * @param slug - Section name as it comes in /dashboard/<slug>.
 * @param context - Active modules and whether the media inspector is on: both add columns and actions.
 * @returns The table, or null when there is no section with that name.
 */
const buildTable = (slug: string, context: DashContext): DashTable | null => {

	const payments = context.modules.includes("payments");
	const base = { slug, filters: [] as DashFilter[], chart: null as DashChart | null, poll: 60000, description: "" };

	if (slug == "users") {
		const columns = [
			col("checked", "flag", "e"), col("active", "flag", "e"), col("allowed", "flag", "ehn", "admin"), col("pendingotc", "flag", "h"), col("banned", "flag", "h"),
			col("username", "profile", "er"), col("pubkey", "pubkey", "er"), col("hex", "pubkey", "erh"), col("domain", "text", "er"), col("comments", "long", "eh"), col("date", "text"),
		];
		if (payments) columns.splice(5, 0, col("paid", "flag"), col("satoshi", "sats"), col("balance", "sats"), col("transactionid", "text", "h"));
		if (context.doubts) columns.push(col("doubt", "flag", "h", "in doubt"));
		return {
			...base, id: "registeredData", module: "nostraddress", title: "Users", object: "user", columns,
			actions: ["add", "edit", "check", "uncheck", "enable", "disable", "admin", "password", ...(payments ? ["pay", "balance"] : []), "ban", "remove"],
			filters: [unchecked(), bannedOnly, ...(context.doubts ? [{ field: "doubt", label: "users", options: [["0", "Nothing odd"], ["1", "In doubt"]] as [string, string][] }] : [])],
			chart: { field: "date", name: "New users", label: "New users" },
		};
	}

	if (slug == "invites") {
		return {
			...base, id: "invitesData", module: "register", title: "Invites", object: "invite",
			description: "Each works once and never expires. People make their own from their account, as many as the settings of their domain say.",
			columns: [
				col("active", "flag", "e"), col("code", "mono"), col("domain", "text", "a"), col("origin", "text", "a", "from"), col("usedby", "text", "", "used by"), col("inviteedate"), col("createdate", "text", "n"),
				col("comments", "long", "en"), col("originid", "text", "h", "origin id"), col("inviteeid", "text", "h", "used by id"),
			],
			filters: [{ field: "unused", label: "Not used yet", value: "1" }],
			actions: ["add", "edit", "enable", "disable", "remove"],
		};
	}

	if (slug == "domains") {
		return {
			...base, id: "domainsData", module: "domains", title: "Domains", object: "domain",
			columns: [col("active", "flag", "e"), col("checked", "flag", "eh"), col("domain", "text", "er"), col("comments", "long", "en")],
			actions: ["add", "edit", "enable", "disable", "remove"],
		};
	}

	if (slug == "lightning") {
		const columns = [col("active", "flag", "en"), col("checked", "flag", "e"), col("pubkey", "pubkey", "er"), col("lightningaddress", "text", "er"), col("comments", "long", "en")];
		if (payments) columns.push(col("transactionid", "text", "h"));
		return {
			...base, id: "lightningData", module: "lightning", title: "Lightning redirects", object: "lightning redirect", columns,
			description: "Lightning addresses of this server that forward to a user's own.",
			actions: ["add", "edit", "enable", "disable", "remove"],
		};
	}

	if (slug == "files") {
		// nsfw is read only here: it always travels with checked, and the edit
		// dialog writes one field at a time.
		const columns = [
			col("checked", "flag", "e"), col("nsfw", "flag"), col("active", "flag", "en"), col("banned", "flag", "h"), col("visibility", "flag", "en", "visible"),
			col("username"), col("npub", "pubkey", "h"), col("pubkey", "pubkey", "h"), col("filename", "file"), col("mimetype"), col("original_hash", "mono", "h"), col("hash", "mono", "h"),
			col("status", "text", "n"), col("dimensions", "text", "hn"), col("filesize", "bytes", "n"), col("date"), col("comments", "long", "eh"),
		];
		if (payments) columns.splice(4, 0, col("paid", "flag", "n"), col("satoshi", "sats", "h"), col("transactionid", "text", "h"));
		return {
			...base, id: "filesData", module: "media", title: "Files", object: "file", columns,
			actions: ["edit", "enable", "disable", "show", "hide", ...(context.inspector ? ["moderate"] : []), ...(payments ? ["pay"] : []), "ban", "remove"],
			filters: [unchecked(), bannedOnly],
			chart: { field: "date", name: "Uploads", label: "Uploads" },
		};
	}

	if (slug == "filetypes") {
		return {
			...base, id: "filetypesData", module: "filetypes", title: "File types", object: "file type",
			description: "What uploads are accepted. A disabled type is rejected.",
			columns: [col("active", "accepted", "e", "state"), col("original_mime", "text", "er"), col("original_extension", "text", "er"), col("converted_mime", "text", "erh"), col("converted_extension", "text", "erh"), col("comments", "long", "en")],
			actions: ["add", "edit", "enable", "disable", "remove"],
		};
	}

	if (slug == "reports") {
		return {
			...base, id: "reportsData", module: "reports", title: "Reports", object: "report",
			description: "Files that people reported (BUD-09). One is handled when its file is banned, wherever you do it, or when you dismiss it. For nudity, marking the file as NSFW is enough. A report tagged CSAM hides the file until it is reviewed, up to 10 files a day per reporter.",
			columns: [
				col("state", "reportstate", "", "status"), col("blob_hash", "blob", "", "file"), col("blob_active", "blobactive", "n", "file state"), col("report_type_extra", "text", "", "type"),
				col("reporter", "pubkey"), col("content", "long", "n"), col("created_at", "time", "", "date"), col("blob_id", "text", "h"), col("event_id", "mono", "h"),
			],
			actions: ["acceptnsfw", "accept", "dismiss", "blobhide", "blobshow"],
			// The pending ones are the work queue.
			filters: [{ field: "todo", label: "To handle only", value: "1", on: true }],
		};
	}

	if (slug == "payments") {
		return {
			...base, id: "paymentsData", module: "payments", title: "Transactions", object: "transaction",
			columns: [
				col("accountid", "text", "n"), col("type"), col("paymentrequest", "mono", "h"), col("paymenthash", "mono"), col("paid", "flag"), col("satoshi", "sats"),
				col("createddate"), col("expirydate", "text", "hn"), col("paiddate", "text", "n"), col("comments", "long", "en"),
			],
			actions: ["edit", "pay", "removeinvoice"],
			chart: { field: "createddate", name: "Transactions", label: "Transactions" },
		};
	}

	if (slug == "security") {
		return {
			...base, id: "ipsData", module: "ips", title: "IP addresses", object: "IP address",
			columns: [
				col("active", "flag", "e"), col("checked", "flag", "e"), col("banned", "flag", "h"), col("ip", "mono"), col("firstseen"), col("lastseen"),
				col("reqcount", "text", "", "requests"), col("infractions", "text", "e"), col("comments", "long", "en"),
			],
			actions: ["edit", "enable", "disable", "ban", "remove"],
			filters: [unchecked(), bannedOnly],
		};
	}

	if (slug == "banned") {
		return {
			...base, id: "bannedData", module: "banned", title: "Banned", object: "ban",
			description: "Everything that is banned. The CSAM still not reported to an authority is what waits for you.",
			columns: [
				col("active", "flag", "e"), col("category", "category"), col("origin", "banorigin"), col("files"), col("reported", "reported", "", "reported (UTC)"),
				col("origintable", "bantype", "", "type"), col("originkey", "bannedkey", "", "what"), col("originid", "text", "h", "id of what is banned"), col("createddate", "time", "", "date"),
				col("reason", "long", "en", "comment"), col("reportref", "long", "n", "reference"), col("objectstatus", "object", "", "stored file"), col("isreported", "flag", "h"),
			],
			actions: ["edit", "enable", "disable", "report", "deleteobjects", "remove"],
			filters: [
				{ field: "isreported", label: "Not reported only", value: "0" },
				{ field: "origintable", label: "types", options: banTypeLabels },
				{ field: "category", label: "categories", options: dashboardBanCategories.map(category => [category.name, category.name]) },
				{ field: "origin", label: "origins", options: [["manual", "Manual"], ["cascade", "Cascade"]] },
			],
		};
	}

	if (slug == "audit") {
		return {
			...base, id: "auditlogData", module: "auditlog", title: "Audit log", object: "audit entry",
			description: "Every state change the server recorded, with who made it. A notice that failed can be sent again.",
			columns: [
				col("createddate", "utc", "", "date (UTC)"), col("eventtype", "auditevent", "", "event"), col("actor", "actor"), col("source", "source"), col("previous_value", "change", "", "change"),
				col("reason", "long", "n"), col("origintable", "text", "hn", "table"), col("originid", "record", "", "record"), col("notified", "notified", "hn"), col("status", "delivery", "", "notice"),
				col("lasterror", "error", "n", "error"), col("attempts", "text", "h"), col("channel", "text", "h"), col("new_value", "text", "h"), col("filehash", "mono", "h"),
				col("pubkey", "pubkey", "h"), col("ip", "mono", "h"), col("tenant", "text", "h"), col("sentdate", "utc", "h", "sent (UTC)"), col("active", "flag", "h"),
			],
			actions: ["resend"],
		};
	}

	if (slug == "relay") {
		return {
			...base, id: "eventsData", module: "relay", title: "Events", object: "event",
			columns: [
				col("active", "flag"), col("checked", "flag", "e"), col("banned", "flag", "h"), col("kind"), col("tags", "long", "hn"), col("event_id", "mono"),
				col("pubkey", "pubkey", "hn"), col("content", "long", "hn"), col("created_at", "time", "", "created"), col("received_at", "time", "", "received"),
			],
			actions: ["edit", "enable", "disable", "ban", "remove"],
			// When it arrived, not the date its author wrote on it.
			chart: { field: "received_at", name: "Events received", label: "Events" },
		};
	}

	if (slug == "connections") {
		return {
			...base, id: "relayWSConnectionsData", module: "relay.connections", title: "Connections", object: "connection", empty: "Nobody is connected right now.",
			description: "Clients connected to the relay right now.",
			columns: [col("ip", "mono"), col("country", "country"), col("reqcount", "text", "", "requests"), col("banned", "flag", "h"), col("domainId", "text", "h"), col("domain"), col("pubkey", "pubkey"), col("comments", "long", "n")],
			actions: ["banip"],
			filters: [{ field: "country", label: "country", outside: true }],
			poll: 15000,
		};
	}

	if (slug == "logs") {
		return {
			...base, id: "loggerData", module: "logs", title: "Logs", object: "message",
			description: "What the server wrote since it started, repeated messages together.",
			columns: [col("severity", "severity"), col("message", "long"), col("times", "count"), col("date", "logdate", "", "last time"), col("first", "logdate", "n", "first time")],
			actions: [],
			filters: [{ field: "severity", label: "levels", options: [["DEBUG", "Debug"], ["INFO", "Info"], ["WARN", "Warn"], ["ERROR", "Error"]] }],
			poll: 15000,
		};
	}

	return null;
};

// The column that says which row it is. It goes first, or a phone only shows the flags.
const leadColumns: Record<string, string> = {
	users: "username", invites: "code", banned: "originkey", domains: "domain", lightning: "lightningaddress", files: "filename",
	filetypes: "original_mime", reports: "blob_hash", security: "ip",
};

/**
 * The definition of a dashboard table for a host, its lead column first.
 * @param slug - Section name as it comes in /dashboard/<slug>.
 * @param context - Active modules and whether the media inspector is on.
 * @returns The table, or null when there is no section with that name.
 */
const dashboardTable = (slug: string, context: DashContext): DashTable | null => {
	const table = buildTable(slug, context);
	if (!table) return null;
	const isLead = (column: DashColumn): boolean => column.field == leadColumns[slug];
	return { ...table, columns: [...table.columns.filter(isLead), ...table.columns.filter(column => !isLead(column))] };
};

/**
 * Finds a dashboard section by the last part of its URL.
 * @param slug - Section name as it comes in /dashboard/<slug>.
 * @returns The section, or null when there is none with that name.
 */
const getDashboardSection = (slug: string): DashSection | null => {
	return dashboardSections.find(section => section.slug == slug) || null;
};

const count = (module: string, field: string, every: number, action: string = "count", show: "total" | "both" = "both", fieldLabel: string = "checked"): DashMetricSource => {
	return { from: "count", module, action, field, show, fieldLabel, every };
};

/**
 * Every figure of the dashboard, by module.
 * @param modules - Names of the active modules of the host.
 * @param memoryDays - relay.memoryDays: how many days of events the relay keeps in memory, 0 for all.
 * @param lmdb - The relay answers from LMDB: no events in memory, and nobody waits in the queues of the workers that read them.
 * @returns The groups whose module is active.
 */
const dashboardMetrics = (modules: string[], memoryDays: number = 0, inspector: boolean = false, lmdb: boolean = false): DashMetricGroup[] => {

	const insight = (field: string) => ({ from: "insights" as const, field });

	const groups: DashMetricGroup[] = [
		{
			label: "Server", module: "", metrics: [
				{ key: "uptime", label: "Uptime", on: "Server", source: { from: "status", field: "uptime" } },
				{ key: "ram", label: "Memory", unit: "MB", on: "Server", source: { from: "status", field: "ramUsage" } },
				{ key: "cpu", label: "CPU", unit: "%", on: "Server", source: { from: "status", field: "cpuUsage" } },
				{ key: "errors", label: "Errors, 24 h", section: "logs", source: insight("errors24h") },
				{ key: "restarts", label: "Restarts, 24 h", also: ["logs"], source: insight("restarts24h") },
				{ key: "backup", label: "Backups", source: insight("backup") },
			],
		},
		{
			label: "People", module: "nostraddress", metrics: [
				{ key: "users", label: "Users", section: "users", on: "People and files", source: count("nostraddress", "checked", 12) },
				{ key: "doubts", label: "Addresses in doubt", source: insight("doubts") },
				{ key: "register-stopped", label: "Registrations stopped, 24 h", also: ["users"], source: insight("registerStopped") },
				{ key: "domains", label: "Domains", section: "domains", source: count("domains", "id", 12, "count", "total") },
			],
		},
		{
			label: "Files", module: "media", metrics: [
				{ key: "files", label: "Files", section: "files", on: "People and files", source: count("media", "checked", 12) },
				{ key: "uploads", label: "Uploads, 24 h", section: "files", source: insight("uploads24h") },
				{ key: "top-uploader", label: "Top uploader, 24 h", unit: "files", also: ["files"], source: insight("topUploader") },
				{ key: "disk-growth", label: "Growth", unit: "GB", also: ["files"], source: insight("diskGrowth") },
			],
		},
		{
			label: "Storage", module: "media", metrics: [
				{ key: "disk-used", label: "Disk used", unit: "%", on: "Server", also: ["files"], source: insight("diskUsed") },
				{ key: "disk-days", label: "Disk full in", on: "Server", source: insight("diskDaysLeft") },
			],
		},
		{
			label: "Review", module: "media", metrics: [
				{ key: "reports", label: "Reported files", section: "reports", source: insight("reportsOpen") },
				{ key: "review-pending", label: "Waiting for review", section: "moderation", source: insight("reviewPending") },
				{ key: "review-done", label: "Reviewed, 24 h", on: "People and files", source: insight("reviewed24h") },
				{ key: "queue", label: "Classifier queue", on: "People and files", source: { from: "status", field: "moderationQueue" } },
			],
		},
		...(inspector ? [{
			label: "AI moderation", module: "media", metrics: [
				{ key: "ai-state", label: "Classifier", on: "People and files", source: insight("aiState") },
				{ key: "ai-failed", label: "Failed, 24 h", source: insight("aiFailed") },
			] as DashMetric[],
		}] : []),
		{
			label: "Relay", module: "relay", metrics: [
				{ key: "events", label: "Events", section: "relay", on: "Relay and payments", source: count("relay", "synced", 3, "countSynced", "both", "in memory") },
				{ key: "relay-quiet", label: "Last event", also: ["relay"], unit: "min ago", source: insight("lastEvent") },
				{ key: "relay-store", label: "Reads from", on: "Relay and payments", source: insight("relayStore") },
				{ key: "connections", label: "Connections", section: "connections", on: "Relay and payments", source: { from: "relay", field: "websocketConnections" } },
				{ key: "pending", label: "Pending writes", also: ["relay"], on: "Relay and payments", source: { from: "relay", field: "pendingEvents" } },
				{ key: "pending-delete", label: "Pending deletes", also: ["relay"], source: { from: "relay", field: "pendingDeleteEvents" } },
				{ key: "queue-events", label: "Events in the queue", also: ["connections"], source: { from: "relay", field: "queueLength" } },
				...(lmdb ? [] : [
					{ key: "workers", label: "Workers", also: ["connections"], source: { from: "relay", field: "workerCount" } },
					{ key: "queue-heavy", label: "Queue, heavy", also: ["connections"], source: { from: "relay", field: "heavyTasksLength" } },
					{ key: "queue-light", label: "Queue, light", also: ["connections"], source: { from: "relay", field: "lightTasksLength" } },
					// Size of the in-memory chunk store: only the events of the last relay.memoryDays,
					// not the whole relay.
					{ key: "memory", label: "Events held in memory", unit: "MB", note: memoryDays > 0 ? `last ${memoryDays} days, not the total` : "all events", also: ["connections"], source: { from: "relay", field: "usedMemory" } },
				] as DashMetric[]),
			],
		},
		{
			label: "Payments", module: "payments", metrics: [
				{ key: "transactions", label: "Transactions", section: "payments", source: count("payments", "paid", 12, "count", "both", "paid") },
				{ key: "unpaid", label: "Unpaid", unit: "sats", also: ["payments"], source: count("payments", "", 12, "unpaidTransactions", "total") },
				{ key: "balance", label: "Received", unit: "sats", also: ["payments"], on: "Relay and payments", source: count("payments", "", 12, "serverBalance", "total") },
			],
		},
		{
			label: "Lightning", module: "lightning", metrics: [
				{ key: "lightning", label: "Redirects", section: "lightning", source: count("lightning", "id", 12, "count", "total") },
			],
		},
	];

	return groups.filter(group => group.module == "" || modules.includes(group.module));
};

/**
 * The figures a section shows above its table: the ones about that data.
 * @param slug - The section.
 * @param modules - Names of the active modules of the host.
 * @param memoryDays - relay.memoryDays.
 * @param lmdb - The relay answers from LMDB.
 * @returns The figures, in overview order.
 */
const dashboardSectionMetrics = (slug: string, modules: string[], memoryDays: number = 0, lmdb: boolean = false): DashMetric[] => {
	return dashboardMetrics(modules, memoryDays, false, lmdb).flatMap(group => group.metrics).filter(metric => metric.section == slug || (metric.also || []).includes(slug));
};

/**
 * What the overview counts by day, week, month or year: the charts over the tables, and the visitors.
 * @param context - Active modules of the host.
 * @returns One entry per chart, the busiest data first.
 */
const dashboardTrends = (context: DashContext): DashTrend[] => {
	return ["relay", "files", "visits", "users", "payments"].flatMap(slug => {
		const section = getDashboardSection(slug);
		if (!section || !context.modules.includes(section.module)) return [];
		if (slug == "visits") return [{ module: "visits", section: slug, chart: { field: "day", name: "Visitors", label: "Visitors" } }];
		const table = dashboardTable(slug, context);
		return table?.chart ? [{ module: table.module, section: slug, chart: table.chart }] : [];
	});
};

/**
 * What the "dashboard" island needs to draw a page.
 * @param slug - The section, "" for the overview.
 * @param context - Active modules of the host.
 * @param memoryDays - relay.memoryDays.
 * @returns For a section its table, the ban categories and the figures on top; for the overview every figure and chart; for the moderation queue the ban categories.
 */
const dashboardPageProps = (slug: string, context: DashContext, memoryDays: number): Record<string, unknown> => {
	if (slug == "") return { groups: dashboardMetrics(context.modules, memoryDays, context.inspector, context.lmdb), trends: dashboardTrends(context) };
	if (slug == "visits") return { visits: true };
	if (slug == "usage") return { usage: true };
	if (slug == "doubts") return { doubts: true };
	if (slug == "backups") return { backups: true };
	if (slug == "moderation") return { moderation: true, categories: dashboardBanCategories };
	return { table: dashboardTable(slug, context), categories: dashboardBanCategories, metrics: dashboardSectionMetrics(slug, context.modules, memoryDays, context.lmdb), map: slug == "connections" };
};

/**
 * Builds the side menu of the dashboard: the overview, then every section whose module is active.
 * @param current - Slug of the section being shown, "" for the overview.
 * @param modules - Names of the active modules of the host.
 * @param waiting - How many things wait in a section, by slug.
 * @returns The entries in order (layout/side-menu.ejs).
 */
const dashboardNav = (current: string, modules: string[], waiting: Record<string, number> = {}): AdminNavItem[] => [
	{ slug: "", label: "Overview", group: "", icon: "gauge", href: "/dashboard", current: current == "", off: false },
	...dashboardSections.filter(section => modules.includes(section.module)).map(section => ({
		slug: section.slug, label: section.label, group: section.group, icon: section.icon,
		href: `/dashboard/${section.slug}`, current: section.slug == current, off: false, count: waiting[section.slug] || 0,
	})),
];

export { dashboardSections, dashboardBanCategories, dashboardTable, dashboardMetrics, dashboardSectionMetrics, dashboardTrends, dashboardPageProps, getDashboardSection, dashboardNav };
export type { DashCellKind, DashColumn, DashFilter, DashChart, DashTable, DashSection, DashContext, DashMetric, DashMetricGroup, DashMetricSource, DashTrend };
