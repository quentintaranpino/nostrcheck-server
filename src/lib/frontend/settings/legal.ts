import type { SettingSection } from "./types.js";

const legal: SettingSection = {
	help: "Shown in the legal notice, the privacy policy and the terms.",
	groups: [{
		fields: [
			{
				key: "server.legal.entityType", type: "choice", label: "Run by", global: true,
				options: [{ value: "individual", label: "A person" }, { value: "company", label: "A company" }],
			},
			{ key: "server.legal.email", type: "text", label: "Contact email", global: true },
			{ key: "server.legal.country", type: "text", label: "Country", global: true },
			{ key: "server.legal.jurisdiction", type: "text", label: "Jurisdiction", global: true, help: "Whose laws apply." },
		],
	}, {
		// The texts print these for a company only (lib/frontend/legal.ts).
		label: "Company",
		when: { key: "server.legal.entityType", is: "company" },
		fields: [
			{ key: "server.legal.company", type: "text", label: "Name", global: true },
			{ key: "server.legal.vat", type: "text", label: "VAT number", global: true },
			{ key: "server.legal.address", type: "text", label: "Address", global: true },
			{ key: "server.legal.phone", type: "text", label: "Phone", global: true },
		],
	}],
};

export { legal };
