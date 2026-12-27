# Plugins

A plugin is one JavaScript file that adds a rule or a reaction of your own to the
server: who can upload, what the relay takes, who can register, and what happens
after a file is stored, somebody registers or a file is reported.

This folder is yours. The plugins that come with the server live in
`src/lib/plugins/builtin` (read them, they are short); what you put here is never
touched by an update, with git, the updater or Docker (the folder is a volume).

## A plugin in five minutes

1. Copy `example.js` to a name of your own, say `plugins/my-rule.js`. Letters,
   numbers, `-` and `_`.
2. Change it. The smallest plugin there is:

   ```js
   export default {
       description: "No zip files.",
       hooks: {
           "upload.before": (file) => file.mime == "application/zip" ? "zip files are not accepted here" : true,
       },
   };
   ```

3. In Settings > Plugins press **Add a plugin** and choose the file. It asks you
   to confirm who you are, loads it to see that it works and puts it in this
   folder, switched off. If it has a mistake, it says which and adds nothing. You
   can also copy the file here yourself and press **Reload plugins**. With
   auto-login on, that is the only way.
4. Open its settings and press **Try it**: it runs once with made-up data and the
   settings on the page, and shows what it answers and how long it took. Nothing
   is refused or stored for real.
5. Turn it on and save. It works from that moment, no restart.

To put a new version, add it again with the same name: the one before is kept as
`.js.old`, and so is one you remove.

## Hooks

A hook is a function `(data, ctx)`. There are two kinds.

**Before** hooks decide. They run in order (lowest `order` first) and the first one
that refuses ends it. Return `true` or nothing to let it pass. Return a sentence to
refuse: whoever sent it reads that sentence (`X-Reason` and `message` on an upload,
`OK false "blocked: ..."` on the relay). `false` refuses without a reason.

| Hook | When | `data` |
| --- | --- | --- |
| `upload.before` | A file arrived, nothing stored yet | `pubkey`, `ip`, `filename`, `mime`, `size`, `hash` |
| `event.before` | An event reached the relay and passed the relay's own rules | `pubkey`, `ip`, `event` |
| `register.before` | Somebody asks for a name | `pubkey`, `ip`, `username`, `domain` |

**After** hooks are told. They run in the background, nobody waits for them, and
what they return or throw never reaches the request.

| Hook | When | `data` |
| --- | --- | --- |
| `upload.after` | The file was accepted | the same, and `url` |
| `event.after` | The event was stored | `pubkey`, `ip`, `event` |
| `register.after` | The name was registered | the same, and `active` |
| `report.after` | A file was reported (BUD-09) | `pubkey`, `ip`, `hashes`, `type`, `content` |

On a relay with traffic, say which kinds you want: `kinds: [1, 30023]`. The rest
never reaches the plugin and costs nothing.

## What a plugin says about itself

```js
export default {
    name: "My rule",              // shown in Settings; the file name if left out
    description: "One sentence.", // on its tile
    about: ["What it does.", "What to know before using it."], // when it is opened
    version: "1.0.0",
    author: "me",
    permissions: ["network"],     // see below
    settings: [ /* see below */ ],
    kinds: [1],                   // relay hooks only
    order: 50,                    // lowest first; 100 if left out
    onError: "refuse",            // or "allow": what happens when it fails
    timeout: 5000,                // ms per call, 100 to 30000
    hooks: { /* ... */ },
};
```

All of it is optional except `hooks`. Without `about`, opening it shows the
description. Both are plain text.

The owner of the server can change `order` and `onError` in Settings.

## Settings of its own

```js
settings: [
    { key: "limit", type: "number", label: "Largest file (MB)", default: 5, min: 1 },
    { key: "mode", type: "choice", label: "Mode", default: "soft", options: ["soft", { value: "hard", label: "Strict" }] },
    { key: "words", type: "list", label: "Words" },
    { key: "token", type: "secret", label: "API token" },
],
```

Types: `text`, `number`, `switch`, `choice`, `list` (typed with commas, arrives as
an array) and `secret` (never shown again once saved). They appear under the
plugin in Settings, can have a different value in each domain, and arrive in
`ctx.settings` with the defaults filled in.

## Trying it

**Try it** lets the owner choose who sends the note or the file, and what it is.
`testWith` says which of them make sense for yours: `"who"`, `"note"`, `"file"` and
`"country"` (it comes in `data.country`, only in a test). An answer can carry a
`note` saying why, only for who tries it:

```js
testWith: ["file"],
hooks: { "upload.before": (file) => ({ allow: file.size < 1e6, reason: "up to 1 MB", note: `It has ${file.size} bytes` }) },
```

## What it can ask the server for

Everything goes through `ctx`. A plugin gets no part of the server's config: only
the domain, the server's public key and its own settings.

| | Needs | |
| --- | --- | --- |
| `ctx.settings`, `ctx.domain`, `ctx.host`, `ctx.server.pubkey`, `ctx.hook`, `ctx.dryRun` | | `dryRun` is true when it is **Try it** |
| `ctx.log.info(...)`, `.warn`, `.error`, `.debug` | | Lines in the server's log, under the plugin's name |
| `await ctx.storage.get(key)`, `.set(key, value, seconds)`, `.delete(key)` | `storage` | Its own small store. Everything expires: a day if you don't say, 30 days at most. 256 KB a value |
| `await ctx.users.get(pubkey)` | `users` | `{ registered, addresses: [{ name, domain, since }], since }` |
| `await ctx.nostr.profile(pubkey)`, `.following(pubkey)`, `.followers(pubkey)` | `nostr` | Asked to other relays, about a second each, remembered ten minutes |
| `await ctx.fetch(url, { method, headers, body, timeout })` | `network` | `{ ok, status, headers, body, json(), text() }`. Public addresses only, 15 s and 1 MB at most |

List what you use in `permissions`. Settings shows it to the owner before the
plugin is turned on, and a call to something not listed fails.

Variables at the top of the file stay in memory between calls, so they are a good
cache. They are lost when the plugin is reloaded or restarted, which can happen at
any time: what has to survive goes in `ctx.storage`.

`plugin.d.ts` has the types. With this line above `export default` your editor
completes and checks the rest:

```js
/** @type {import("./plugin").Plugin} */
```

## When a plugin fails

- An error, or no answer in time (5 seconds unless the plugin says otherwise),
  counts as a failure. What happens to the upload or event is the owner's choice
  per plugin: **Refuse** (the default) or **Let through**.
- A plugin stuck in a loop is stopped and started again. The server is never
  blocked by it.
- Five failures in a row pause the plugin for a minute, then it is tried again.
  While paused it answers by the same choice, at once.
- Settings shows the last errors, how many calls it took, how many it refused and
  its average time.

## How far a plugin can reach

Each plugin runs in a thread of its own, apart from the server: it can't block it
or crash it, its memory and time are limited, and it gets none of the server's
config or environment.

It is not a sandbox. A plugin is still code running on your machine with the
server's user: it can read files and open connections by itself. The permissions
say what it asks the server for, they don't lock it in. Read a plugin before you
install it, and only install plugins you trust.

## Plugins written before 0.8.0

The old shape (`export default function () { return { module, execute } }`) still
runs if it only used what the plugins shipped then used: `globals.redis.get/set`,
`globals.nostr.NIP01.getPubkey*`, `globals.registered.getUsernames`,
`globals.config.server.pubkey` and `globals.logger`. Anything else fails with a
message in Settings. It can't give a reason or have settings. To bring one up to
date, move `execute` into a hook:

```js
// before
export default function () {
    return { order: 1, module: "media", execute: async (input, globals) => input.pubkey != "..." };
}
// after
export default {
    order: 1,
    hooks: { "upload.before": (file, ctx) => file.pubkey != "..." ? true : "not for this key" },
};
```
