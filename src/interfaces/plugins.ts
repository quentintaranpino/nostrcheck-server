// What a plugin is for the server. The plugin itself only ever sees plain data
// sent to its worker: these types never reach it. Authors have plugins/plugin.d.ts.

// before: can refuse. after: told in the background, its answer is ignored.
const pluginHooks = {
	"upload.before": { before: true, what: "uploads" },
	"event.before": { before: true, what: "relay events" },
	"register.before": { before: true, what: "registrations" },
	"upload.after": { before: false, what: "uploaded files" },
	"event.after": { before: false, what: "stored events" },
	"register.after": { before: false, what: "new users" },
	"report.after": { before: false, what: "reported files" },
} as const;

type PluginHook = keyof typeof pluginHooks;

// What a plugin asks the server for through its context.
const pluginPermissions = {
	network: "outside requests",
	users: "user lookups",
	nostr: "Nostr lookups",
	storage: "its own storage",
} as const;

type PluginPermission = keyof typeof pluginPermissions;

type PluginSettingType = "text" | "number" | "switch" | "choice" | "list" | "secret";

interface PluginSetting {
	key: string;
	type: PluginSettingType;
	label: string;
	help: string;
	placeholder: string;
	default: string | number | boolean | string[];
	options: { value: string; label: string }[];
	min?: number;
	max?: number;
}

// What can be chosen to try it with from the settings page.
const pluginTries = ["who", "note", "file", "country"] as const;
type PluginTry = typeof pluginTries[number];

// Who sends it and what, in a test. What isn't there is made up.
interface PluginTestWith {
	// Somebody the server has never seen, instead of whoever tests.
	stranger?: boolean;
	note?: string;
	mime?: string;
	size?: number;
	country?: string;
}

type PluginOnError = "refuse" | "allow";

interface PluginManifest {
	// As shown. The file name is what the config knows it by.
	name: string;
	// Short, for its tile.
	description: string;
	// Long, for when it is opened: a paragraph each.
	about: string[];
	version: string;
	author: string;
	hooks: PluginHook[];
	// Relay events it wants. Empty: all.
	kinds: number[];
	permissions: PluginPermission[];
	settings: PluginSetting[];
	order: number;
	onError: PluginOnError;
	// Milliseconds a call can take.
	timeout: number;
	// Written for the first plugin format, run through the adapter.
	legacy: boolean;
	tries: PluginTry[];
}

// What a plugin gets besides the data of the hook. Nothing of the config but this.
interface PluginEnv {
	domain: string;
	host: string;
	server: { pubkey: string };
	settings: { [key: string]: unknown };
}

interface PluginVerdict {
	allowed: boolean;
	// Why not, for whoever sent it.
	reason: string;
	// Refused because a plugin failed, not because it said no.
	failed: boolean;
}

interface PluginError {
	at: number;
	hook: string;
	message: string;
}

type PluginState = "off" | "ready" | "paused" | "broken";

interface PluginInfo {
	name: string;
	title: string;
	description: string;
	version: string;
	author: string;
	source: "builtin" | "own";
	legacy: boolean;
	hooks: PluginHook[];
	permissions: PluginPermission[];
	// In the domain asked for.
	enabled: boolean;
	order: number;
	onError: PluginOnError;
	state: PluginState;
	// Why it can't be used, when broken.
	problems: string[];
	// Seconds left of a pause.
	pausedFor: number;
	calls: number;
	refused: number;
	errors: number;
	timeouts: number;
	dropped: number;
	restarts: number;
	averageMs: number;
	lastErrors: PluginError[];
	// What the tables of the dashboard knew a plugin by.
	module: string;
}

interface PluginTestResult {
	hook: PluginHook;
	outcome: "pass" | "refuse" | "done" | "error";
	reason: string;
	// What the plugin says about its answer, only for who tests.
	note: string;
	ms: number;
}

export { pluginHooks, pluginPermissions, pluginTries };
export type { PluginHook, PluginPermission, PluginSettingType, PluginSetting, PluginOnError, PluginManifest, PluginEnv, PluginVerdict, PluginError, PluginState, PluginTry, PluginTestWith, PluginInfo, PluginTestResult };
