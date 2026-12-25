import type { SettingSection } from "./types.js";

const storage: SettingSection = {
	groups: [{
		fields: [
			{
				key: "storage.type", type: "choice", label: "Where files are kept", global: true,
				options: [{ value: "local", label: "This server" }, { value: "remote", label: "S3 bucket" }],
				note: { tone: "danger", text: "Files already stored are not moved." },
			},
		],
	}, {
		when: { key: "storage.type", is: "local" },
		fields: [
			{ key: "storage.local.mediaPath", type: "text", label: "Files folder", global: true, required: true, help: "Ends with a slash.", pattern: ".*/", rule: "It has to end with a slash" },
		],
	}, {
		// The client of the bucket is made at the start (lib/storage/remote.ts).
		when: { key: "storage.type", is: "remote" },
		help: "These apply after a restart.",
		fields: [
			{ key: "storage.remote.bucketName", type: "text", label: "Bucket", global: true },
			{ key: "storage.remote.endpoint", type: "text", label: "Endpoint URL", global: true },
			{ key: "storage.remote.accessKeyId", type: "text", label: "Access key ID", global: true },
			{ key: "storage.remote.secretAccessKey", type: "password", label: "Secret access key", global: true },
			{ key: "storage.remote.region", type: "text", label: "Region", global: true, help: "For Cloudflare R2, auto." },
		],
	}, {
		// Uploads go through this folder with either storage.
		fields: [
			{ key: "storage.local.tempPath", type: "text", label: "Temporary folder", global: true, required: true, help: "Where uploads are processed. Ends with a slash.", pattern: ".*/", rule: "It has to end with a slash" },
		],
	}],
};

export { storage };
