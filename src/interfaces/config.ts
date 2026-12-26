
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
		"tosFilePath" : "resources/tos.md",
		"privacyFilePath" : "resources/privacy.md",
		"legalFilePath" : "resources/legal.md",
		"updateSource": "https://api.github.com/repos/quentintaranpino/nostrcheck-server/releases/latest",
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
		},
	},
	"logger" :  {
		"minLevel": "5", 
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
	},
	"security" : {
		"maxDefaultRequestMinute": 300,
		"media" : {
			"maxUploadsMinute": 10,
		},
		"register" : {
			"maxRegisterDay": 2,
		},
		"relay" : {
			"maxMessageMinute": 600,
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
			"max_subscriptions": 10,
			"max_filters": 20,
			"max_limit": 1000,
			"max_subid_length": 100,
			"max_event_tags": 500,
			"max_content_length": 20000,
			"min_pow_difficulty": 0,
			"auth_required": false,
			// Only accept events whose author is a relay member (registered, allowed or joined).
			"restricted_writes": false,
			"created_at_lower_limit": 94608000,
			"created_at_upper_limit": 300,
		},
		"language_tags": ["en", "es"],
		"tags": [],
		"workers": 2,
		"isolated": false,
		"memoryDays": 90,
		// NIP-04 DMs accepted per author and day (0 = no limit).
		"dmMaxPerDay": 1000,
		// Where relay events live: "mysql" (memory chunks + MySQL), "shadow" (the same, with
		// LMDB written and compared next to it), "lmdb" or "lmdb-only".
		"storage": "mysql",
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
		"pages": {
			"home":     { 	"title": "{server.host}",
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
			"register": { 	"title": "Register — {server.host}",
							"description": "",
							"noindex": false
			},
			"gallery":  {	"title": "Gallery — {server.host}",
							"description": "",
							"noindex": false
			},
			"directory": { 	"title": "Directory — {server.host}",
							"description": "",
							"noindex": false
			},
			"tools":     { 	"title": "Nostr key converter (npub, hex, nsec) and tools — {server.host}",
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
			"docs":      { 	"title": "Docs — {server.host}",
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
			"cdn":     { 	"title": "Upload — {server.host}",
							"description": "",
							"noindex": true
			},
			"relay":     { 	"title": "Relay — {server.host}",
							"description": "",
							"noindex": false,
							"pageTitle" : "",
							"pageSubtitle" : "",
							"intro": "",
			}
		}
	}
}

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



export { Modules, Module, necessaryKeys, defaultConfig, localPath, configStore};