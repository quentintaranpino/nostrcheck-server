// The text of the home page until the admin writes another (Settings > Appearance). Markdown.
const DEFAULT_HOME_TEXT = `## What is Nostr?

Nostr is an open social network that nobody owns. You don't open an account with a company, you create a key, and with it you sign what you write. The same key works in every Nostr app, so you can change apps and keep your name, your notes and the people you follow.

This site gives you what a Nostr app needs, a name people can find, a place for your files and a relay that keeps your notes.

It runs on [nostrcheck-server](https://github.com/quentintaranpino/nostrcheck-server), free software that anyone can install. If it is useful to you, you can send some sats to its author at [public@nostrcheck.me](lightning:public@nostrcheck.me).`;

// How it is read, the same on the page and in the preview of the settings.
const MARKDOWN = { html: true, breaks: true, linkify: true, typographer: true };

export { DEFAULT_HOME_TEXT, MARKDOWN };
