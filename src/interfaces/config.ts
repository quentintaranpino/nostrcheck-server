import { DEFAULT_BLOCK } from "../lib/frontend/customblock.js";


interface Modules {
	[key: string]: Module;
}

interface Module {
    enabled: boolean;
    path: string;
    methods: string[];
    description: string;
    name: string;
}

const necessaryKeys = [	
	"server.host", 
	"server.port", 
	"server.pubkey", 
	"server.secretKey", 
	"server.tosFilePath", 
	"server.privacyFilePath", 
	"database.host",
	"database.user",
	"database.password",
	"database.database"
]

const defaultConfig = {

	"environment" : "development",
	"multiTenancy": false,
	"autoLogin" : true,
	"server": {
		"host": "localhost",
		"port": 3000,
		"listenHost": "",
		"pubkey": "",
		"secretKey": "",
		"firstAdmin": "",
		"statusPage": "",
		"tosFilePath" : "resources/tos.md",
		"privacyFilePath" : "resources/privacy.md",
		"legalFilePath" : "resources/legal.md",
		"updateSource": "https://api.github.com/repos/quentintaranpino/nostrcheck-server/releases/latest",
		// Copies of the server (lib/backup). Apart from files, what goes in is on from the start.
		"backups": {
			"enabled": false,
			"every": "day",
			"time": "04:00",
			"relay": true,
			"database": true,
			"settings": true,
			"files": false,
			"unreviewed": true,
			"folder": "backups/",
			"daily": 2,
			"weekly": 1,
			"monthly": 1,
			"minFreeGB": 10,
			"locked": false,
			"password": ""
		},
		"legal" : {
			"entityType": "individual",
			"email": "",
			"country": "",
			"jurisdiction": "",
			"company": "",
			"address": "",
			"vat": "",
			"phone": ""
		},
		"availableModules": {
			"nostraddress" :{
				"name": "nostraddress",
				"enabled": true,
				"path": "/nostraddress",
				"methods": ["GET"],
				"description": "This module returns the pubkey for a nostraddress name for each domain."
			},
			"media":{
				"name": "media",
				"enabled": true,
				"path": "/media",
				"methods": ["GET","POST","PUT","DELETE"],
				"description": "This module handles file uploads, downloads, delete, mirror, file tags, etc."
			},
			"lightning" :{
				"name": "lightning",
				"enabled": true,
				"path": "/lightningaddress",
				"methods": ["GET","PUT", "DELETE"],
				"description": "This module handles lightning redirections for a nostraddress."
			},
			"verify" :{
				"name": "verify",
				"enabled": true,
				"path": "/verify",
				"methods": ["POST"],
				"description": "This module can verify a nostr note integrity and timestamp."
			},
			"register" : {
				"name": "register",
				"enabled": true,
				"path": "/register",
				"methods": ["POST"],
				"description": "This module handles usernames creation from trusted pubkeys."
			},
			"domains" : {
				"name": "domains",
				"enabled": true,
				"path": "/domains",
				"methods": ["GET", "PUT"],
				"description": "This module handle lists of registered domains and usernames."
			},
			"admin" : {
				"name": "admin",
				"enabled": true,
				"path": "/admin",
				"methods": ["GET","POST"],
				"description": "Admin API, reboot, update remove and modify fields, server status, etc."
			},
			"frontend" : {
				"name": "frontend",
				"enabled": true,
				"path": "/",
				"methods": ["GET","POST"],
				"description": "This module handles the frontend, login page, register, dashboard, etc."
			},
			"payments" : {
				"name": "payments",
				"enabled": false,
				"path": "/payments",
				"methods": ["POST"],
				"description": "This module handles payments, balance, invoices, etc."
			},
			"plugins" : {
				"name": "plugins",
				"enabled": false,
				"path": "/plugins",
				"methods": ["GET"],
				"description": "This module handles plugins, load, unload, etc."
			},
			"relay" : {
				"name": "relay",
				"enabled": false,
				"path": "/relay",
				"methods": ["WebSocket", "GET"],
				"description": "This module handles the Nostr relay"
			},
			"security" : {
				"name": "security",
				"enabled": true,
				"path": "/",
				"methods": ["Library"],
				"description": "This module handles security, ip logs, automatic ban, etc."
			},
		}
	},
	"database": {
		"host": "127.0.0.1",
		"user": "",
		"password": "",
		"database": ""
	},
	"redis": {
		"host": "127.0.0.1",
		"port": "6379",
		"user": "default",
		"password": "",
		"expireTime": 300,
		"instancePrefix": "",
	},
	"media" : {
		"maxMBfilesize": 100,
		"cdnCacheSeconds": 3600,
		"maxInputPixels": 200000000,
		"allowPublicUploads" : true,
		// Storage per key, counted over every domain. Keys with an address here get
		// registeredGB, the rest anonymousGB; past that, extra GB are paid from the balance.
		"quota" : {
			"enabled" : false,
			"anonymousGB" : 0.5,
			"registeredGB" : 1,
			"pricePerGbMonth" : 500,
			"maxPaidGB" : 100
		},
		"reports" : {
			"enabled" : true
		},
		"returnURL" : "",
		"useCDNPrefix" : false,
		"transform" : {
			"enabled" : true,
			"media":{
				"undefined" : {
					"width" : "640",
					"height" : "480"
				},
				"image" : {
					"width" : "1280",
					"height" : "960"
				},
				"video" : {
					"width" : "720",
					"height" : "480"
				}
			},
			"avatar" : {
				"width" : "400",
				"height" : "400"
			},
			"banner" : {
				"width" : "900",
				"height" : "300"
			}
		},
		"mediainspector" : {
			"enabled": false,
			"type" : "local",
			"local" : {
				"modelName": "quentintaranpino/nsfw-image-classifier",
				"strictness": 0,
			},
			"remote" : {
				"endpoint": "",
				"apikey": "",
				"secretkey": ""
			},
			// type "llm": the local one decides, and an AI model asked by API (lib/moderation/llm.ts) gives
			// its opinion of the ones that wait for a person.
			"llm" : {
				"endpoint": "",
				"model": "",
				"apikey": "",
				// Questions a day, 0 for no limit.
				"dailyLimit": 1000,
				"guide": "You help the admin of a public file server with the uploads that wait for review. Say in one sentence what can be seen and why it is a problem or not. Say SAFE when anybody can see it, UNSAFE for nudity, sex, gore or drugs, and QUESTIONABLE when it is only suggestive or you are not sure.",
			},
		},
	},
	"logger" :  {
		"minLevel": "4",
		"filename": "nostrcheck-api",
		// Rotation. These are the names the logger reads; the values are what
		// it was already falling back to.
		"fileSize": "10M",
		"fileInterval": "1d",
		"fileCompress": "gzip",
		"logPath": "logs/",
		"memoryLogSeconds": 300,
		"sendDM": false,
		"sendPubkey": ""
	},
	"session" : {
		"secret": "",
		"maxAge": 3600000
	},
	"storage" : {
		"type": "local",
		"local" : {
			"mediaPath": "files/",
			"tempPath": "tmp/"
		},
		"remote" : {
			"endpoint": "https://<your_r2_account_id>.r2.cloudflarestorage.com",
			"accessKeyId": "<your_r2_access_key_id>",
			"secretAccessKey": "<your_r2_secret_access_key>",
			"region": "auto",
			"s3ForcePathStyle": true,
			"bucketName": "your-bucket-name"
		}
	},
	"payments" : {
		"LNAddress": "",
		"paymentProvider": "lnbits",
		"invoicePaidInterval": 60,
		"satoshi" : {
				"mediaMaxSatoshi": 1000,
				"registerMaxSatoshi": 1000,
				// The longest username. The ones in between cost something in between.
				"registerMinSatoshi": 1,
				"balanceMaxSatoshi": 0,
		},
		"allowUnpaidUploads": true,
		"sendMessageToPubkey": false,
		"paymentProviders": {
			"lnbits": {
				"nodeUrl": "",
				"readKey": "",
			},
			"nwc": {
				"url": "",
			},
		}

	},
	"register" : {
		"minUsernameLength": 3,
		"maxUsernameLength": 20,
		"minPasswordLength": 12,
		"requireinvite": false,
		// Invites each address can make on a domain that asks for one. They don't expire.
		"invitesPerUser": 3,
		// Whether people are offered to add them to their Nostr lists, when they register and once in the account.
		"offerRelay": true,
		"offerFiles": true,
		// AI assistants can ask at /mcp if a name is free. They never register.
		"assistants": true,
		// What nostr.json says (NIP-05), and the names nobody can take.
		"addresses" : {
			// The relays each person writes to, from their own list.
			"relays": true,
			// Ours for the ones without a known list.
			"ownRelay": false,
			// Key that _@domain answers with, hex or npub. Empty: the key of the server.
			"domainKey": "",
			"reserved": ["admin", "administrator", "support", "help", "info", "security", "abuse"] as string[],
		},
	},
	"security" : {
		"maxDefaultRequestMinute": 300,
		"media" : {
			"maxUploadsMinute": 10,
		},
		"register" : {
			"maxRegisterDay": 2,
			// Free addresses each connection can register in 30 days, 0 for no limit.
			"maxFreeRegisterMonth": 5,
		},
		"relay" : {
			"maxMessageMinute": 600,
			// Messages at once before the limit per minute counts.
			"maxMessageBurst": 300,
		},
		// Once a day, which addresses look like spam or made by a robot (lib/doubts.ts).
		"doubts" : {
			"enabled": true,
			// local: the rules of this server. llm: an AI model also gives its opinion of the ones they find.
			"type": "local",
			// Asked too, up to five: this relay alone knows little of most people. Some large ones limit how much one address can read, these take it.
			"relays": ["wss://relay.ditto.pub", "wss://relay.primal.net", "wss://relay.nos.social", "wss://purplepag.es"],
			"llm" : {
				"endpoint": "",
				"model": "",
				"apikey": "",
				// Questions a day, 0 for no limit.
				"dailyLimit": 100,
				"guide": "You help the admin of a Nostr server with addresses that may be spam or made by a robot. You get a summary of what the server found and counted, their profiles and some notes. Weigh all of it and decide by yourself, a rule can be wrong. Say person for somebody who talks about different things, also when they write a lot, greet every day, share links or talk about bitcoin. Say robot for something automatic that does no harm, like a clock, news or prices, and for addresses made by the same hand, like many empty ones with names made by a machine, or invented people registered together with pictures from the same generator. Say spam for the same advertising again and again, scam when they want to take money or keys, impersonation when they pretend to be somebody known, and unsure when there is not enough to say.",
			},
		},
		// Active IP bans mirrored to a Cloudflare account IP list (lib/security/cloudflare.ts).
		"cloudflare" : {
			"enabled": false,
			"apiToken": "",
			"accountId": "",
			"listName": "nostrcheck_banned",
		},
	},
	// Outbound notices only. The audit log itself is always written: it is the
	// record of what happened, not a feature you turn off.
	"notifications" : {
		"enabled": true,
		"webhook" : {
			"url": "",
			"secret": "",
		},
		"retries": 3,
		"timeout": 10000,
		"dedupeWindow": 300,
		"maxPerMinute": 20,
		"events" : {
			"csam_report": true,
			"illegal_report": true,
			"banned_hash_reupload": true,
			"banned": true,
		},
		"reporter" : {
			"enabled": false,
			"provider": "noop",
		},
	},
	"plugins" : {
		"path": "plugins",
		"list": {
		},
	},
	"relay" : {
		"description": "",
		"contact": "",
		"limitation": {
			"max_message_length": 256000,
			"max_subscriptions": 200,
			"max_filters": 100,
			"max_limit": 1000,
			"max_subid_length": 100,
			"max_event_tags": 2000,
			"max_content_length": 65536,
			"min_pow_difficulty": 0,
			"auth_required": false,
			// Only accept events whose author is a relay member (registered, allowed or joined).
			"restricted_writes": false,
			"created_at_lower_limit": 94608000,
			"created_at_upper_limit": 300,
		},
		"language_tags": ["en", "es"],
		"tags": [],
		// Notes with these hashtags, or marked as sensitive by their author, stay out of the
		// public pages. The relay keeps serving them.
		// What other relays have of the notes of our people, kept ready (lib/readynotes.ts)
		"readyNotes": true,
		"feedHiddenTags": ["nsfw", "nsfl", "porn", "xxx"],
		"feedHideSensitive": true,
		"workers": 2,
		"isolated": false,
		"memoryDays": 90,
		// The version other relays and directories are told. Empty: this one, build included.
		"announcedVersion": "",
		// NIP-04 DMs accepted per author and day (0 = no limit).
		"dmMaxPerDay": 1000,
		// Where the relay reads its events: "lmdb" (what MySQL already had is imported by
		// itself), "lmdb-only" (the same with no copy in MySQL, and no way back), "shadow" (memory chunks + MySQL, with LMDB written and compared next to
		// it) or "mysql" (memory chunks + MySQL alone).
		"storage": "lmdb",
		"lmdb": {
			"path": "data/relay-lmdb",
			// Only used when the store is created.
			"pageSize": 8192,
			"maxCursors": 4096,
			// Fraction of the REQs compared against LMDB in shadow mode.
			"shadowSample": 0.01,
			// Fraction of the REQ filters written to logs/relay-filters.ndjson (0 = off).
			"filterSample": 0,
			// Below this free space the store stops taking events.
			"minFreeMB": 2048,
		},
		// Public WebSocket URL shown on the pages. Empty means wss://relay.<host>.
		"url": "",
	},
	"appearance": {
		"siteName": "",
		// The theme last picked. Only a name: it fills the settings under it, and those rule.
		"theme": "nostrcheck",
		// Emphasis colour of the v8 pages (links, buttons, the current tab). Empty is the
		// nostrcheck purple.
		"accentColor": "",
		// The pages of a section use its colour instead. Empty keeps the one it has.
		"sectionColors": true,
		"mediaColor": "",
		"relayColor": "",
		"identityColor": "",
		"paymentsColor": "",
		// plain, tinted, gradient
		"background": "plain",
		// geist, plain, condensed, serif, mono, system
		"fonts": "geist",
		// square, soft, round
		"corners": "square",
		// What a visitor gets before choosing: system, light, dark
		"colorMode": "system",
		// network, image, none
		"homeCover": "network",
		// rows, grid, columns
		"galleryLayout": "rows",
		// A line above the files of each hour
		"galleryHours": true,
		// What the home page has under its cover, in order: connect, custom, relay, files, popular, notes, people
		"homeSections": ["connect", "files", "notes", "people"],
		// The custom block, in markdown. It goes in one column, center, right or left (its pictures) or columns
		"homeBlockText": DEFAULT_BLOCK,
		"homeBlockLayout": "one",
		// list, or cards
		"relayLayout": "list",
		// new, or active (the ones people answer, share or like today)
		"relayOrder": "choose",
		"directoryLayout": "list",
		// Who goes first in the directory: active (lately), or new
		"directoryOrder": "choose",
		"pages": {
			"home":     { 	"title": "{server.host} — Nostr server",
							"description": "",
							"noindex": false,
							"pageTitle" : "",
							"pageSubtitle" : "",
							"intro": "",
			},
			"login":    { 	"title": "Sign in — {server.host}",
							"description": "",
							"noindex": false,
			},
			"register": { 	"enabled": true,
							"title": "Get a Nostr address (NIP-05) — {server.host}",
							"description": "",
							"noindex": false
			},
			"gallery":  {	"enabled": true,
							"title": "Nostr gallery: images and videos — {server.host}",
							"description": "",
							"noindex": false
			},
			"directory": { 	"enabled": true,
							"title": "Nostr directory: people and their addresses — {server.host}",
							"description": "",
							"noindex": false
			},
			"tools":     { 	"enabled": true,
							"title": "Nostr key converter (npub, hex, nsec) and tools — {server.host}",
							"description": "",
							"noindex": false
			},
			"converter": { 	"enabled": true,
							"title": "npub to hex converter, free Nostr key converter — {server.host}",
							"description": "",
							"noindex": false
			},
			"dashboard": { 	"title": "Dashboard — {server.host}",
							"description": "",
							"noindex": true
			},
			"settings":  { 	"title": "Settings — {server.host}",
							"description": "",
							"noindex": true
			},
			"docs":      { 	"enabled": true,
							"title": "Nostr API docs: Blossom, NIP-96 and NIP-05 — {server.host}",
							"description": "",
							"noindex": false
			},
			"tos":       { 	"title": "Terms of service — {server.host}",
							"description": "",
							"noindex": false
			},
			"privacy":   { 	"title": "Privacy — {server.host}",
							"description": "",
							"noindex": false
			},
			"legal":     { 	"title": "Legal — {server.host}",
							"description": "",
							"noindex": false
			},
			"profile":   { 	"title": "Profile — {server.host}",
							"description": "",
							"noindex": false
			},
			"cdn":     { 	"enabled": true,
							"title": "Nostr file hosting: upload images and videos — {server.host}",
							"description": "",
							"noindex": false
			},
			"relay":     { 	"enabled": true,
							"title": "Nostr relay and its latest notes — {server.host}",
							"description": "",
							"noindex": false,
							"pageTitle" : "",
							"pageSubtitle" : "",
							"intro": "",
			}
		}
	}
}

// Titles earlier versions came with. A page that still has one of these was never edited, so it
// takes the current one (and the upload page, hidden from search engines back then, shows up).
const oldPageTitles: { [page: string]: string[] } = {
	home: ["{server.host} — Home", "{server.host}"],
	login: ["{server.host} — Login"],
	register: ["{server.host} — Register", "Register — {server.host}"],
	gallery: ["{server.host} — Gallery", "Gallery — {server.host}"],
	directory: ["{server.host} — Directory", "Directory — {server.host}"],
	tools: ["{server.host} — Nostr tools", "{server.host} — Tools"],
	docs: ["{server.host} — Docs", "Docs — {server.host}"],
	tos: ["{server.host} — Terms"],
	privacy: ["{server.host} — Privacy"],
	legal: ["{server.host} — Legal"],
	cdn: ["{server.host} — CDN", "Upload — {server.host}"],
	relay: ["{server.host} — Relay", "Relay — {server.host}"],
};

const localPath = "./config/local.json";

interface ConfigStore {
	global: any;
	tenants: { [domainId: string]: any };
	domainMap: {
		idToDomain: { [id: string]: string };
		domainToId: { [domain: string]: string };
	};
}
		
const configStore : ConfigStore = {
	global: {},
	tenants: {},
	domainMap: {
		idToDomain: {},  
		domainToId: {},
	}
};



export { Modules, Module, necessaryKeys, defaultConfig, oldPageTitles, localPath, configStore};