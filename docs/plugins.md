# Plugins

A plugin adds a rule of your own: who can upload, what the relay takes, who can register, or what happens after. Turn on Plugins in Settings > Modules, and then each one in Settings > Plugins.

Every plugin has its own settings, and they can be different in each domain. **Try it** runs it once with made-up data and says what it would answer, without refusing anybody. Do that before you turn it on.

## The ones that come with the server

| | |
| --- | --- |
| **Country filter** | Refuses people by their country, or only accepts some. |
| **Address in use** | Only for people who show their address of this server in their Nostr profile. |
| **Web of trust** | Only for the people a key follows or who follow it, and their circle if you want. |
| **Note filter** | Chooses which notes the relay takes, by kind, words, mentions or hashtags. |
| **Upload rules** | File types and sizes for people without an address here, and a wait for new ones. |
| **Notify** | Tells your phone or a webhook about uploads, new users and reports. |

If a plugin fails, it refuses the upload or the event unless you choose **Let through**. One that keeps failing is paused for a minute and tried again. Its page shows the last errors.

## Writing one

A plugin is one JavaScript file. This is a complete one:

```js
export default {
    description: "No zip files.",
    hooks: {
        "upload.before": (file) => file.mime == "application/zip" ? "zip files are not accepted here" : true,
    },
};
```

Press **Add a plugin** in Settings > Plugins and choose the file, or copy it to the `plugins/` folder and press **Reload plugins**. While auto-login is on only the second way works.

There are hooks before and after an upload, an event of the relay and a registration, and one after a report. A plugin can have settings, store things, ask other servers and look up Nostr profiles. All of it is explained in [`plugins/README.md`](../plugins/README.md), next to an example and the types for your editor.

Updates don't touch your `plugins/` folder.

## Only install plugins you trust

Each one runs apart from the server and can't block it. But it is code on your machine: it can read files and open connections. Read it before you add it.

## Plugins written before 0.8.0

The old format, a function that returns `module` and `execute`, still works for the usual things. Its page in Settings says if it uses something that is gone. The [README](../plugins/README.md#plugins-written-before-080) shows how to bring one up to date, and it is worth it: the new format can say why it refuses.
