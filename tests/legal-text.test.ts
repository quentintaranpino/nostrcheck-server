import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { fillLegalText, getLegalText } from "../src/lib/frontend/legal.js";

const files = ["tos", "privacy", "legal"].map(name => ({ name, text: readFileSync(`resources/${name}.md`).toString() }));
const empty = { entityType: "individual", email: "", country: "", jurisdiction: "", company: "", address: "", vat: "", phone: "" };
const full = { entityType: "company", email: "legal@site.test", country: "Spain", jurisdiction: "Barcelona", company: "Site $& SL", address: "Street 1", vat: "", phone: "" };

describe("legal texts", () => {
	it.each(files)("$name reads well with nothing filled in", ({ text }) => {
		for (const legal of [empty, undefined]) {
			const filled = fillLegalText(text, "site.test", "abc", legal);
			expect(filled).not.toMatch(/SERVER[A-Z]|LEGALINFO|undefined|\*\*\s*\*\*|\*\* [a-z]+\*\*|via\s*\.|in\s*\./);
		}
	});
	it.each(files)("$name shows the details when they are set", ({ name, text }) => {
		const filled = fillLegalText(text, "site.test", "abc", full);
		expect(filled).not.toMatch(/SERVER[A-Z]|LEGALINFO/);
		if (name != "privacy") expect(filled).toContain("**Spain**");
		if (name != "tos") expect(filled).toContain("legal@site.test");
	});
	it("drops the lines of the operator that are not set", () => {
		expect(getLegalText(empty)).not.toMatch(/Country|Jurisdiction|email/);
		expect(getLegalText(full)).toContain("operated by **Site $& SL**");
	});
	it("keeps a value with a dollar sign as it is", () => {
		expect(fillLegalText("LEGALINFO", "h", "c", full)).toContain("Site $& SL");
	});
	it("understands the old wording in an operator's own copy", () => {
		const old = "applicable to **SERVERCOUNTRY jurisdiction** SERVERJURISDICTION.";
		expect(fillLegalText(old, "h", "c", empty)).toBe("applicable to the country where the service operates and its jurisdiction.");
		expect(fillLegalText(old, "h", "c", full)).toBe("applicable to **Spain** and **Barcelona**.");
	});
});
