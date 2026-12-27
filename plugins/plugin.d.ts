// Types for whoever writes a plugin. Put this line above "export default" and
// the editor completes and checks the rest:
//
//   /** @type {import("./plugin").Plugin} */

export interface Plugin {
	/** As shown in Settings. The file name if left out. */
	name?: string;
	/** A line for its tile in Settings, up to 300 characters. */
	description?: string;
	/** The long explanation, seen when it is opened. Plain text: a list of paragraphs, or one text with an empty line between them. */
	about?: string | string[];
	version?: string;
	author?: string;
	/** What it asks the server for. A call to something not listed here fails. */
	permissions?: Permission[];
	/** Its own settings, shown in Settings and handed over in ctx.settings. Up to 24. */
	settings?: Setting[];
	/** Relay events it wants, for "event.before" and "event.after". Empty: all. Say them: the rest never reaches it. */
	kinds?: number[];
	/** The lowest runs first. 100 if left out. The owner can change it. */
	order?: number;
	/** What happens to an upload or event when a check fails or doesn't answer. "refuse" if left out. The owner can change it. */
	onError?: "refuse" | "allow";
	/** Milliseconds a call can take, 100 to 30000. 5000 if left out. */
	timeout?: number;
	/** What the owner can choose to try it with in Settings. Who sends it, and a note or a file if it checks them, if left out. "country" comes in data.country, only in a test. */
	testWith?: ("who" | "note" | "file" | "country")[];
	hooks: {
		"upload.before"?: Check<Upload>;
		"event.before"?: Check<RelayEvent>;
		"register.before"?: Check<Registration>;
		"upload.after"?: Told<Upload & { url: string }>;
		"event.after"?: Told<RelayEvent>;
		"register.after"?: Told<Registration & { active: boolean }>;
		"report.after"?: Told<Report>;
	};
}

export type Permission = "network" | "users" | "nostr" | "storage";

export interface Setting {
	/** Letters, numbers and _, starting with a letter. */
	key: string;
	type: "text" | "number" | "switch" | "choice" | "list" | "secret";
	label: string;
	help?: string;
	placeholder?: string;
	/** Not for a secret. */
	default?: string | number | boolean | string[];
	/** For a choice. */
	options?: (string | { value: string; label: string })[];
	/** For a number. */
	min?: number;
	max?: number;
}

/**
 * Lets it pass with true or nothing. Refuses with a sentence, which whoever sent
 * it gets to read (one line, 200 characters), or with false for no reason.
 */
export type Answer = boolean | string | void | { allow: boolean; reason?: string; /** Why, only for who tries it in Settings. */ note?: string };
export type Check<Data> = (data: Data, ctx: Context) => Answer | Promise<Answer>;
export type Told<Data> = (data: Data, ctx: Context) => void | Promise<void>;

export interface Upload {
	/** Hex. Who signed the upload. */
	pubkey: string;
	ip: string;
	filename: string;
	mime: string;
	/** Bytes. */
	size: number;
	/** SHA-256 of what was sent. */
	hash: string;
}

export interface RelayEvent {
	pubkey: string;
	ip: string;
	event: { id: string; pubkey: string; created_at: number; kind: number; tags: string[][]; content: string; sig: string };
}

export interface Registration {
	pubkey: string;
	ip: string;
	username: string;
	domain: string;
}

export interface Report {
	/** Who reports. */
	pubkey: string;
	ip: string;
	/** SHA-256 of the files reported. */
	hashes: string[];
	/** NIP-56: nudity, malware, profanity, illegal, spam, impersonation, other. */
	type: string;
	content: string;
}

export interface Context {
	/** The hook being run. */
	hook: string;
	/** The domain of the server it happened on. Plugins and settings are per domain. */
	domain: string;
	/** The host of the request: cdn.example.com, relay.example.com... */
	host: string;
	server: { pubkey: string };
	/** The plugin's own settings in this domain, defaults filled in. */
	settings: { [key: string]: any };
	/** True when it is "Try it" in Settings, with made-up data. */
	dryRun: boolean;
	/** Lines in the server's log, under the plugin's name. */
	log: { debug: Log; info: Log; warn: Log; error: Log };
	/** Needs "storage". A small store of the plugin's own. Everything in it expires. */
	storage: {
		get(key: string): Promise<any>;
		/** seconds: 1 to 30 days, one day if left out. The value up to 256 KB as JSON. */
		set(key: string, value: any, seconds?: number): Promise<boolean>;
		delete(key: string): Promise<boolean>;
	};
	/** Needs "users". */
	users: {
		/** Who a pubkey (hex) is on this server. `since` is when its oldest address was registered, in seconds. */
		get(pubkey: string): Promise<{ registered: boolean; addresses: { name: string; domain: string; since: number }[]; since: number }>;
	};
	/** Needs "nostr". Asked to other relays, about a second each, kept ten minutes. Pubkeys in hex. */
	nostr: {
		profile(pubkey: string): Promise<{ name?: string; nip05?: string; lud16?: string; about?: string; picture?: string; [field: string]: any }>;
		following(pubkey: string): Promise<string[]>;
		followers(pubkey: string): Promise<string[]>;
	};
	/**
	 * Needs "network". A request to the outside, made by the server: only public
	 * addresses, 15 seconds at most (5 if left out), the answer cut at 1 MB.
	 */
	fetch(url: string, options?: { method?: string; headers?: { [name: string]: string }; body?: string; timeout?: number }): Promise<{
		ok: boolean;
		status: number;
		headers: { [name: string]: string };
		body: string;
		cut: boolean;
		text(): string;
		json(): any;
	}>;
}

type Log = (...parts: any[]) => void;
