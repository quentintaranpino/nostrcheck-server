// Where the documentation (docs/, lib/frontend/docs.ts) explains a setting, for the ones that need more than a sentence.

// Page, and the chapter in it, of each section of the settings.
const SECTIONS: { [slug: string]: string } = {
	server: "configuration#server",
	modules: "configuration#modules",
	database: "configuration#database-and-redis",
	backups: "backups",
	logging: "configuration#logs",
	appearance: "your-site#how-it-looks",
	pages: "your-site#turning-pages-off",
	addresses: "registration#what-an-address-says",
	register: "registration",
	media: "file-hosting",
	storage: "configuration#storage",
	relay: "relay",
	payments: "payments",
	plugins: "plugins",
	security: "configuration#security",
	notifications: "notifications",
};

const SETTINGS: { [key: string]: string } = {
	"autoLogin": "getting-started#first-steps",
	"multiTenancy": "multi-tenancy",
	"environment": "reverse-proxy",
	"server.updateSource": "updating",
	"register.requireinvite": "registration#by-invitation",
	"register.assistants": "names#from-an-ai-assistant",
	"media.useCDNPrefix": "file-hosting#the-cdn-name",
	"media.reports.enabled": "moderation#reports",
	"media.quota.enabled": "file-hosting#storage-limit",
	"security.doubts.enabled": "moderation#checking-people",
	"media.mediainspector.type": "moderation#a-second-opinion-from-an-ai",
	"security.doubts.type": "moderation#a-second-opinion-from-an-ai",
	"media.mediainspector.enabled": "moderation#the-model-that-looks-at-files",
	"storage.type": "file-hosting#on-s3",
	"relay.workers": "relay#the-relay-is-slow-or-uses-too-much",
	"relay.limitation.auth_required": "relay#who-can-use-it",
	"payments.paymentProvider": "payments#connecting-a-wallet",
	"payments.satoshi.registerMaxSatoshi": "payments#prices",
	"payments.satoshi.balanceMaxSatoshi": "payments#balance",
	"security.cloudflare.enabled": "reverse-proxy#cloudflare",
	"notifications.webhook.url": "notifications#a-webhook",
	"logger.sendDM": "notifications#errors-by-dm",
};

const linkTo = (page: string | undefined): string => page ? `/documentation/${page}` : "";

/** Address of what the documentation says of a section, "" without it. */
const sectionDocs = (slug: string): string => linkTo(SECTIONS[slug]);

/** The same of a setting. */
const settingDocs = (key: string): string => linkTo(SETTINGS[key]);

export { SECTIONS, SETTINGS, sectionDocs, settingDocs };
