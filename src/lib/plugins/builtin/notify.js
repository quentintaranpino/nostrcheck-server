// Tells an address of yours when a file is uploaded, somebody registers or a
// file is reported: a webhook with JSON, or an ntfy topic for your phone.
import { createHmac } from "node:crypto";

const TITLES = { "upload.after": "File uploaded", "register.after": "New user", "report.after": "File reported" };
const SWITCH = { "upload.after": "uploads", "register.after": "registrations", "report.after": "reports" };

const short = (key) => `${String(key || "").slice(0, 8)}…`;

const inWords = (hook, data) => {
	if (hook == "upload.after") return `${data.filename} (${data.mime}, ${Math.round(data.size / 1024)} KB) by ${short(data.pubkey)}\n${data.url}`;
	if (hook == "register.after") return `${data.username}@${data.domain}${data.active ? "" : " (not active yet)"}`;
	return `${data.hashes.length} file${data.hashes.length == 1 ? "" : "s"} reported as ${data.type} by ${short(data.pubkey)}\n${data.hashes.join("\n")}`;
};

const send = async (data, ctx) => {
	const { url, format, secret } = ctx.settings;
	if (!ctx.settings[SWITCH[ctx.hook]] && !ctx.dryRun) return;
	if (!/^https?:\/\//.test(url)) {
		if (ctx.dryRun) throw new Error("Set the address first");
		return;
	}

	const title = `${ctx.dryRun ? "Test: " : ""}${TITLES[ctx.hook]} on ${ctx.domain}`;
	const headers = {};
	let body;
	if (format == "ntfy") {
		body = inWords(ctx.hook, data);
		headers.Title = title;
		headers.Tags = ctx.hook == "report.after" ? "warning" : "white_check_mark";
		if (secret) headers.Authorization = `Bearer ${secret}`;
	} else {
		body = JSON.stringify({ event: ctx.hook.split(".")[0], domain: ctx.domain, at: Math.floor(Date.now() / 1000), test: ctx.dryRun, title, data });
		headers["Content-Type"] = "application/json";
		// Same header and signature as the server's own notifications.
		if (secret) headers["X-Nostrcheck-Signature"] = createHmac("sha256", secret).update(body, "utf8").digest("hex");
	}

	const response = await ctx.fetch(url, { method: "POST", headers, body, timeout: 8000 });
	if (!response.ok) throw new Error(`The address answered ${response.status}`);
};

export default {
	name: "Notify",
	description: "Tells your phone or a webhook about uploads, new users and reports.",
	about: [
		"For your phone, install the ntfy app, make up a topic with a name hard to guess, and put its address here, such as https://ntfy.sh/that-name. Choose ntfy in Sent as.",
		"For a program of yours, put the address of a webhook. It gets a JSON for each thing that happens. With a secret, every message is signed so you know it comes from this server.",
		"It is told afterwards, so nobody waits for it and nothing is refused if it fails.",
	],
	version: "1.0.0",
	author: "nostrcheck",
	permissions: ["network"],
	testWith: [],
	settings: [
		{ key: "url", type: "text", label: "Address", placeholder: "https://ntfy.sh/my-topic" },
		{ key: "format", type: "choice", label: "Sent as", default: "json", options: [{ value: "json", label: "JSON (webhook)" }, { value: "ntfy", label: "ntfy" }] },
		{ key: "secret", type: "secret", label: "Secret", help: "Webhook: signs the body (HMAC-SHA256, in X-Nostrcheck-Signature). ntfy: the access token of the topic." },
		{ key: "uploads", type: "switch", label: "Uploaded files", default: true },
		{ key: "registrations", type: "switch", label: "New users", default: true },
		{ key: "reports", type: "switch", label: "Reported files", default: true },
	],
	hooks: {
		"upload.after": send,
		"register.after": send,
		"report.after": send,
	},
};
