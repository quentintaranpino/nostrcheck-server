import { createHash } from "crypto";

// The only inline script of the pages. It runs before any stylesheet, so the
// saved theme is there from the first paint. The two colours mirror --bg; the
// build fails if they drift.
const themeScript = `
		(function () {
			var dark = true;
			try {
				var saved = localStorage.getItem('theme');
				dark = saved === 'dark' || (saved !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
			} catch (e) { /* private mode: follow the default */ }
			document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
			if (!dark) document.querySelector('meta[name="theme-color"]').setAttribute('content', '#fcfbfe');
		})();
	`;

const themeHash = `'sha256-${createHash("sha256").update(themeScript, "utf8").digest("base64")}'`;

const policy = (secure: boolean): string => {
	// A server without HTTPS (a home network, a local test) links its own files
	// and its relay without it too.
	const web = secure ? "https:" : "https: http:";
	const sockets = secure ? "wss:" : "wss: ws:";
	return [
		"default-src 'self'",
		`script-src 'self' ${themeHash}`,
		// Style attributes only: they carry numbers and colours of the template.
		"style-src 'self'",
		"style-src-attr 'unsafe-inline'",
		// Pictures and media of any Nostr server; blob: and data: are local previews.
		`img-src 'self' data: blob: ${web}`,
		`media-src 'self' blob: ${web}`,
		"font-src 'self'",
		// Other relays, other Blossom servers, the addresses of other domains.
		`connect-src 'self' ${web} ${sockets}`,
		// The PDF preview.
		"frame-src blob:",
		"object-src 'none'",
		"base-uri 'none'",
		"form-action 'self'",
		"frame-ancestors 'self'",
	].join("; ");
};

const securePolicy = policy(true);
const plainPolicy = policy(false);

/**
 * The Content-Security-Policy of the pages: our scripts and nothing else.
 * @param secure - Whether the page is served over HTTPS.
 * @returns The value of the header.
 */
const pagePolicy = (secure: boolean): string => secure ? securePolicy : plainPolicy;

export { pagePolicy, themeScript };
