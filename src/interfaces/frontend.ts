interface localUserMetadata {
	hostedFiles : number;
	usernames : JSON[];
	pubkey : string;
	npub: string;
	lud16: string;
}

interface Page {
  path: string;
  lastmod?: string;
  changefreq?: "always" | "hourly" | "daily" | "weekly" | "monthly" | "yearly" | "never";
  priority?: number;
}

const sitemapPages: Page[] = [
	{
		path: "/",
		changefreq: "daily",
		priority: 1.0
	},
	{
		path: "/register",
		changefreq: "monthly",
		priority: 0.8
	},
	{
		path: "/gallery",
		changefreq: "daily",
		priority: 0.5
	},
	{
		path: "/media",
		changefreq: "monthly",
		priority: 0.5
	},
	{
		path: "/documentation",
		changefreq: "daily",
		priority: 0.5
	},
	{
		path: "/documentation/names",
		changefreq: "weekly",
		priority: 0.5
	},
	{
		path: "/directory",
		changefreq: "daily",
		priority: 0.5
	},
	{
		path: "/relay",
		changefreq: "daily",
		priority: 0.5
	},
	{
		path: "/tools",
		changefreq: "monthly",
		priority: 0.5
	},
	{
		path: "/converter/",
		changefreq: "monthly",
		priority: 0.8
	},
	{
		path: "/privacy",
		changefreq: "weekly",
		priority: 0.5
	},
	{
		path: "/tos",
		changefreq: "weekly",
		priority: 0.5
	},
	{
		path: "/legal",
		changefreq: "weekly",
		priority: 0.5
	}
]

// When something of each registered key last got here, and how many public files it has.
interface DirectoryActivity { last: Map<string, number>, files: Map<string, number> }

export { localUserMetadata, Page, DirectoryActivity, sitemapPages };