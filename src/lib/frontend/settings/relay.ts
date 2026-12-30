import type { SettingSection } from "./types.js";

const relay: SettingSection = {
	groups: [{
		fields: [
			{ key: "relay.description", type: "text", label: "Description", help: "What clients show about the relay." },
			{ key: "relay.contact", type: "text", label: "Contact", help: "Besides the server's public key." },
			{
				key: "relay.icon", type: "file", label: "Icon",
				preview: { src: "/static/resources/relay-icon.png", width: 61, height: 61 },
			},
			{
				key: "relay.url", type: "text", label: "Address", placeholder: "wss://relay.example.com",
				help: "Shown to users. Empty: relay. and the domain.",
				pattern: "\\s*(wss?://.+)?", rule: "It has to start with wss://",
			},
			{ key: "relay.language_tags", type: "list", label: "Languages", placeholder: "en" },
			{ key: "relay.workers", type: "number", label: "Worker processes", global: true, min: 1, help: "Fewer than the CPU cores of the server. Applies after a restart." },
			{ key: "relay.isolated", type: "checkbox", label: "Isolated", help: "Each domain's relay keeps its events apart from the other domains." },
		],
	}, {
		label: "Notes on the web",
		fields: [
			{ key: "relay.readyNotes", type: "checkbox", label: "Keep conversations ready", global: true, help: "Brings what other relays have of the notes of your people, so they open at once." },
			{ key: "relay.feedHiddenTags", type: "list", label: "Hidden hashtags", placeholder: "nsfw", help: "Their notes don't show on the pages. The relay keeps them." },
			{ key: "relay.feedHideSensitive", type: "checkbox", label: "Hide sensitive notes", help: "The ones their author marked with a content warning." },
		],
	}, {
		label: "Limits",
		fields: [
			{ key: "relay.limitation.auth_required", type: "checkbox", label: "Members only", help: "Clients have to log in to read or publish (NIP-42)." },
			// Also with the one above on: a member can send somebody else's event.
			{ key: "relay.limitation.restricted_writes", type: "checkbox", label: "Only events by members", help: "Events by anyone else are refused." },
			{ key: "relay.dmMaxPerDay", type: "number", label: "DMs per author and day", help: "The old kind (NIP-04). 0: no limit." },
			{ key: "relay.limitation.max_message_length", type: "number", label: "Longest message (KB)", min: 1000, scale: 1000, help: "Raising it needs a restart. A domain can't go over the global value." },
			{ key: "relay.limitation.max_subscriptions", type: "number", label: "Subscriptions per connection" },
			{ key: "relay.limitation.max_filters", type: "number", label: "Filters per subscription" },
			{ key: "relay.limitation.max_limit", type: "number", label: "Events per filter" },
			{ key: "relay.limitation.max_subid_length", type: "number", label: "Longest subscription ID" },
			{ key: "relay.limitation.max_event_tags", type: "number", label: "Tags per event" },
			{ key: "relay.limitation.max_content_length", type: "number", label: "Longest content (characters)" },
			{ key: "relay.limitation.min_pow_difficulty", type: "number", label: "Proof of work", help: "Difficulty asked of each event (NIP-13). 0: none." },
			{ key: "relay.limitation.created_at_lower_limit", type: "number", label: "Oldest event (days)", scale: 86400, reads: "days", help: "How far in the past its date can be." },
			{ key: "relay.limitation.created_at_upper_limit", type: "number", label: "Future event (seconds)", reads: "seconds", help: "How far ahead its date can be." },
			{ key: "relay.tags", type: "list", label: "Allowed tags", help: "Besides the standard ones. Without any, all of them." },
		],
	}],
};

export { relay };
