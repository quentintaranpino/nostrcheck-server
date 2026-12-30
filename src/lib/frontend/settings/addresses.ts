import { isOn } from "../../config/modules.js";
import type { SectionDefinition, Setting } from "./types.js";

const addresses: SectionDefinition = config => ({
	help: "What apps read about the names of this server (NIP-05).",
	groups: [{
		label: "Relays",
		fields: [
			{ key: "register.addresses.relays", type: "checkbox", label: "Say the relays of each person", help: "The ones of their own Nostr list, so apps find their notes." },
			...(isOn(config?.server?.availableModules, "relay") ? [{
				key: "register.addresses.ownRelay", type: "checkbox", label: "Say ours when they have none", help: "Good when your users publish on your relay.",
				when: { key: "register.addresses.relays", is: true },
			} as Setting] : []),
		],
	}, {
		label: "Names",
		fields: [
			{
				key: "register.addresses.reserved", type: "list", label: "Reserved names", placeholder: "admin", pattern: "[a-zA-Z0-9_\\-]+", rule: "Letters, numbers, dashes and underscores",
				help: "Nobody can register them. Who already has one keeps it, and you can still give them.",
			},
			{
				key: "register.addresses.domainKey", type: "text", label: "Who the domain is", placeholder: "npub1...", pattern: "\\s*(npub1[a-z0-9]{58}|[0-9a-fA-F]{64})?\\s*", rule: "It has to be a public key, npub or hex",
				help: "The key of the address that is only your domain. Empty, the one of the server.",
				helpLink: { words: "the one of the server", section: "server", key: "server.pubkey" },
			},
		],
	}],
});

export { addresses };
