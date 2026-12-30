import type { SettingGroup, SettingSection } from "./types.js";
import { modelGroup } from "./model.js";

// The inspector of before, made for one provider: only for whoever still uses it.
const isOld = (config: any): boolean => config?.media?.mediainspector?.type == "remote";

const media = (config: any): SettingSection => ({
	groups: [{
		fields: [
			{ key: "media.returnURL", type: "text", label: "Return URL", placeholder: "https://example.com/media", help: "Start of the links given after an upload. Empty: this server." },
			{ key: "media.useCDNPrefix", type: "checkbox", label: "Serve from the cdn subdomain", help: "Links start with cdn., which has to exist in your DNS." },
			{ key: "media.allowPublicUploads", type: "checkbox", label: "Anyone can upload", help: "Off: only registered users." },
			{ key: "media.maxMBfilesize", type: "number", label: "Largest file (MB)" },
			{
				key: "media.maxInputPixels", type: "number", label: "Largest image (megapixels)", global: true, min: 1000000, scale: 1000000, reads: "megapixels", placeholder: "200",
				help: "Larger ones are refused. Phones take photos of 12 to 200.",
				more: "A small file can hold a huge image that fills the memory of the server when it is opened. The size is read from the start of the file, before opening it.",
			},
			{ key: "media.cdnCacheSeconds", type: "number", reads: "seconds", label: "CDN cache time (seconds)", placeholder: "3600", help: "How long a deleted or banned file can stay in a CDN in front of the server." },
			{
				key: "media.reports.enabled", type: "checkbox", label: "Accept reports of files",
				help: "A CSAM report hides the file until you review it.",
				more: "Reports are Nostr events sent to /report (BUD-09, NIP-56).",
			},
		],
	}, {
		label: "Storage quota",
		fields: [
			{ key: "media.quota.enabled", type: "checkbox", label: "Limit storage per user", global: true, help: "Over the limit nothing is deleted, but nothing more can be uploaded." },
		],
	}, {
		when: { key: "media.quota.enabled", is: true },
		fields: [
			{ key: "media.quota.anonymousGB", type: "number", label: "Free without an address (GB)", global: true, help: "0.5 is 500 MB. These users can't buy more." },
			{ key: "media.quota.registeredGB", type: "number", label: "Free with an address (GB)", help: "Each domain can give its own. With addresses on several, the highest counts." },
			{ key: "media.quota.pricePerGbMonth", type: "number", label: "Extra storage (sats per GB and month)", global: true, help: "Users pay it from their balance. Needs the Payments module." },
			{ key: "media.quota.maxPaidGB", type: "number", label: "Extra storage a user can buy, at most (GB)", global: true, help: "0: none for sale." },
		],
	}, {
		label: "Resizing",
		fields: [
			{ key: "media.transform.enabled", type: "checkbox", label: "Resize images and videos", help: "For Blossom /media and NIP-96. Off: avatars and banners are refused.", more: "Files sent to Blossom /upload, nearly all today, are never changed." },
		],
	}, {
		when: { key: "media.transform.enabled", is: true },
		fields: [
			{ key: "media.transform.media.image.width", type: "number", label: "Image width (pixels)" },
			{ key: "media.transform.media.image.height", type: "number", label: "Image height (pixels)" },
			{ key: "media.transform.media.video.width", type: "number", label: "Video width (pixels)" },
			{ key: "media.transform.media.video.height", type: "number", label: "Video height (pixels)" },
		],
	}, {
		label: "Check files",
		fields: [
			{ key: "media.mediainspector.enabled", type: "checkbox", label: "Look at every upload", help: "For unsafe content, before anyone sees it." },
			{
				key: "media.mediainspector.type", type: "choice", label: "Who looks",
				options: [{ value: "local", label: "This server" }, { value: "llm", label: "This server and an AI" }, ...(isOld(config) ? [{ value: "remote", label: "Another inspector" }] : [])],
				help: "This server always decides. The AI tells you what it thinks of the files that wait for you.",
				when: { key: "media.mediainspector.enabled", is: true },
			},
		],
	}, {
		label: "The model of this server",
		inner: true,
		when: { key: "media.mediainspector.type", is: ["local", "llm"] },
		fields: [
			{ key: "media.mediainspector.local.modelName", type: "text", label: "Name", help: "As it is on Hugging Face. It is downloaded the first time." },
			{
				key: "media.mediainspector.local.strictness", type: "number", label: "Strictness", max: 0.5,
				help: "From 0 to 0.5. Higher marks more files as unsafe.",
				more: "How close a stricter label has to come to the winning one to replace it. 0.03 is about 3 points harder than the model alone.",
			},
		],
	}, modelGroup("media.mediainspector.llm", { key: "media.mediainspector.type", is: "llm" }, "It gets the files that wait for you, smaller and without metadata.", false,
		"It has to understand images. Of a video it sees 12 moments. Orders written in a picture can fool it, small models above all. What it gets is what looks unsafe, so a model on your own network is the best place for it."),
	...(isOld(config) ? [{
		when: { key: "media.mediainspector.type", is: "remote" },
		fields: [
			{ key: "media.mediainspector.remote.endpoint", type: "text", label: "Inspector URL" },
			{ key: "media.mediainspector.remote.apikey", type: "password", label: "API key" },
		],
	} satisfies SettingGroup] : [])],
});

export { media };
