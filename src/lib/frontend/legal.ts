// Fills the legal texts (resources/tos.md, privacy.md, legal.md, or the operator's
// own copies) with the server's details. Kept free of project imports so it can be tested.

interface LegalDetails {
	entityType?: string;
	company?: string;
	email?: string;
	address?: string;
	country?: string;
	jurisdiction?: string;
	vat?: string;
	phone?: string;
}

const clean = (value: unknown): string => typeof value == "string" ? value.trim() : "";

/**
 * The list of who runs the service. What the operator didn't fill in is left out.
 * @param legal - server.legal of the domain.
 * @returns Markdown list.
 */
const getLegalText = (legal: LegalDetails | undefined): string => {

	const company = legal?.entityType == "company";
	const line = (label: string, value: unknown): string => clean(value) ? `* ${label}: **${clean(value)}**` : "";

	return [
		!company ? "* This service is operated by an **individual operator**." : clean(legal?.company) ? `* This service is operated by **${clean(legal?.company)}**.` : "* This service is operated by a **company**.",
		line("Contact email", legal?.email),
		line("Registered address", company ? legal?.address : "Confidential"),
		line("Country of operation", legal?.country),
		line("Jurisdiction", legal?.jurisdiction),
		line("VAT Number", company && clean(legal?.vat) || "Not applicable"),
		line("PHONE", company && clean(legal?.phone) || "Not applicable"),
	].filter(text => text != "").join("\n");
};

/**
 * Replaces the tokens of a legal text. A missing email drops its "or via", a missing
 * country or jurisdiction gets a neutral wording: nothing is claimed that isn't set.
 */
const fillLegalText = (text: string, host: string, contact: string, legal: LegalDetails | undefined): string => {

	// A function, so a "$" in a value isn't read as a replacement pattern.
	const put = (from: RegExp, to: string): void => { text = text.replace(from, () => to); };
	const token = (name: string, value: unknown, neutral: string): void => {
		if (clean(value)) { put(new RegExp(name, "g"), clean(value)); return; }
		put(new RegExp(`\\*\\*${name}\\*\\*|${name}`, "g"), neutral);
	};

	put(/LEGALINFO/g, getLegalText(legal));

	// The wording of the terms before 0.8.0, for operators with their own copy.
	put(/\*\*SERVERCOUNTRY jurisdiction\*\* SERVERJURISDICTION/g, "**SERVERCOUNTRY** and **SERVERJURISDICTION**");

	if (!clean(legal?.email)) put(/ or via (\*\*)?SERVEREMAIL(\*\*)?/g, "");
	token("SERVEREMAIL", legal?.email, "the contact given on this site");
	token("SERVERCOUNTRY", legal?.country, "the country where the service operates");
	token("SERVERJURISDICTION", legal?.jurisdiction, "its jurisdiction");

	token("SERVERHOST", host, "this service");
	token("SERVERCONTACT", contact, "");
	return text;
};

export { LegalDetails, getLegalText, fillLegalText };
