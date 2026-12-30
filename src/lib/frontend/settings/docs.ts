// Where the wiki explains a setting, for the ones that need more than a sentence.

const WIKI = "https://github.com/quentintaranpino/nostrcheck-server/wiki";

// Page of the wiki, and the chapter in it, of each section of the settings.
const SECTIONS: { [slug: string]: string } = {
	server: "Configuration#server",
	modules: "Configuration#modules",
	database: "Configuration#database-and-redis",
	logging: "Configuration#logs",
	appearance: "Configuration#appearance-and-pages",
	pages: "Configuration#appearance-and-pages",
	register: "Registration",
	media: "File-hosting",
	storage: "Configuration#storage",
	relay: "Relay",
	payments: "Payments",
	plugins: "Plugins",
	security: "Configuration#security",
	notifications: "Notifications",
};

const SETTINGS: { [key: string]: string } = {
	"autoLogin": "Getting-started#first-steps",
	"multiTenancy": "Multi-tenancy",
	"environment": "Reverse-proxy",
	"server.updateSource": "Updating",
	"register.requireinvite": "Registration#by-invitation",
	"media.useCDNPrefix": "File-hosting#the-cdn-name",
	"media.reports.enabled": "Moderation#reports",
	"media.quota.enabled": "File-hosting#storage-limit",
	"media.mediainspector.enabled": "Moderation#the-model-that-looks-at-files",
	"storage.type": "File-hosting#on-s3",
	"relay.workers": "Relay#the-relay-is-slow-or-uses-too-much",
	"relay.limitation.auth_required": "Relay#who-can-use-it",
	"payments.paymentProvider": "Payments#connecting-a-wallet",
	"payments.satoshi.registerMaxSatoshi": "Payments#prices",
	"payments.satoshi.balanceMaxSatoshi": "Payments#balance",
	"security.cloudflare.enabled": "Reverse-proxy#cloudflare",
	"notifications.webhook.url": "Notifications#a-webhook",
	"logger.sendDM": "Notifications#errors-by-dm",
};

const linkTo = (page: string | undefined): string => page ? `${WIKI}/${page}` : "";

/** Address of what the wiki says of a section, "" without it. */
const sectionDocs = (slug: string): string => linkTo(SECTIONS[slug]);

/** The same of a setting. */
const settingDocs = (key: string): string => linkTo(SETTINGS[key]);

export { SETTINGS, WIKI, sectionDocs, settingDocs };
