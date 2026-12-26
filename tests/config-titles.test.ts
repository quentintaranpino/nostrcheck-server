import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/interfaces/config.js";
import { renewPageTitles } from "../src/lib/config/local.js";

describe("page titles of earlier versions", () => {

	it("take the current one, unless somebody edited them", () => {
		const local = { appearance: { pages: {
			gallery: { title: "{server.host} — Gallery", description: "mine", noindex: true },
			relay: { title: "My relay" },
			cdn: { title: "{server.host} — CDN", noindex: true },
		} } } as any;
		expect(renewPageTitles(defaultConfig, local)).toBe(true);
		const pages = defaultConfig.appearance.pages as any;
		expect(local.appearance.pages.gallery).toEqual({ title: pages.gallery.title, description: "mine", noindex: true });
		expect(local.appearance.pages.relay.title).toBe("My relay");
		expect(local.appearance.pages.cdn).toEqual({ title: pages.cdn.title, noindex: false });
		// Once is enough: the next start changes nothing.
		expect(renewPageTitles(defaultConfig, local)).toBe(false);
	});
});
