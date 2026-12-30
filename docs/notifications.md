# Notifications

The server can tell you when something serious happens. There are three ways, and you can use all of them.

## A webhook

Write an address in Settings > Notifications. The server sends a `POST` with JSON when a file is reported as child abuse or as illegal, when somebody tries to upload a banned file, and when something is banned. You choose which.

```json
{
  "version": 1,
  "id": 1520,
  "eventtype": "csam_report",
  "detectedat": "2026-12-27T10:15:00Z",
  "server": "example.com",
  "tenant": "example.com",
  "origin": { "table": "mediafiles", "id": "8123" },
  "actor": "system",
  "source": "system",
  "pubkey": "...",
  "ip": "...",
  "previous_value": "",
  "new_value": "",
  "filehash": "...",
  "action": "",
  "reason": "",
  "details": {}
}
```

The headers `X-Nostrcheck-Event` and `X-Nostrcheck-Id` repeat the type and the id. If the same id comes twice, it is the same notice tried again.

With a **secret**, each one is signed in `X-Nostrcheck-Signature`: `sha256=` and the HMAC-SHA256 of the body. Check it over the body as it came, before reading the JSON:

```js
import crypto from "crypto";

const isFromMyServer = (rawBody, header, secret) => {
    const mine = "sha256=" + crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
    return mine.length == header.length && crypto.timingSafeEqual(Buffer.from(mine), Buffer.from(header));
};
```

Answer with a 2xx in less than 10 seconds. It is tried 3 times. Redirects are not followed.

**Report to the authorities** is in the page but does nothing yet.

## Your phone

The plugin **Notify** tells you about new files, new users and reports, through [ntfy](https://ntfy.sh) or a webhook. Install the ntfy app, choose a topic that nobody can guess, turn the plugin on in Settings > Plugins and write `https://ntfy.sh/your-topic` with the format `ntfy`. **Try it** sends one.

## Errors by DM

In Settings > Logging, **Send errors by DM** sends you the errors of the server as a Nostr message, the same one once an hour at most. Write your key in hex, or they go to the server's own.
