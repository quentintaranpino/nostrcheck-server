# Moderation

If anyone can upload, sooner or later somebody uploads what they shouldn't. This is what you have to deal with it.

## The model that looks at files

Turn on **Look at every upload** in Settings > Files. A model looks at each image, and at some frames of each video, and marks the unsafe ones. The ones it can't decide on wait for you.

It runs on this server. The install script and the Docker image bring what it needs (Python and torch), and the model is downloaded the first time. It works without a graphics card, with some memory and a few seconds per file. If you installed with `--no-moderation`, run the installer again without it.

**Strictness** makes it mark more files. Start at 0 and look at what it lets through.

A file marked as NSFW stays out of the gallery and the public lists. Whoever has the link can still open it.

## Checking files

Dashboard > Check files shows the ones that wait, and lets you mark many at once and undo it. Reported files are there until you handle them.

## Checking people

Once a day the server looks for addresses that may be spam or made by a robot. Dashboard > Check people shows them with the reasons: many made by the same hand, the same note again and again, or reports from people you trust. Trust starts at the administrators and goes on to who they follow.

Nobody is switched off until you say so, and you can undo it for 30 days.

The rest have nothing odd and need nothing from you. If you want to go through them, mark one or many as checked in Dashboard > Users. It is a note for you, it changes nothing for them.

It reads your relay and up to five others. Choose them, or turn it all off, in Settings > Register.

## A second opinion from an AI

Files and people can also go to an AI model of your choice, at home (Ollama, LM Studio, llama.cpp, vLLM) or outside, anything with the chat format of OpenAI. Choose **This server and an AI** in Settings > Files or in Settings > Register, write its address and its name, and press the button to try it.

This server decides as always. The AI only says what it thinks, in a sentence, of what waits for you: it never approves, hides or switches off anything. For files it needs a model that understands images. What it gets are the files that look unsafe, so one on your own network is the best place for them.

## Reports

Anyone can report a file from the site or from an app that speaks BUD-09. A report of child abuse hides the file at once, until you look at it. Others leave it visible. One key can hide 10 files a day at most, so that nobody uses it to empty your gallery.

Turn reports off in Settings > Files if you have another way to receive them.

## Bans

You can ban a file, a key, a note or an address, from their rows in the dashboard. Each ban has a category:

| | |
| --- | --- |
| CSAM | Child abuse. Bans the key and the address too, and sets their other files aside. |
| Service abuse | Somebody using your server as free hosting for something else. The same. |
| Illegal, violence, questionable, other | Only what you ban. |

A banned file can't be uploaded again by anyone and stops being served on every link. Dashboard > Banned has the list, and there you can lift a ban.

With Cloudflare, banned addresses can be stopped before they reach you and banned files leave its cache. See [Reverse proxy](reverse-proxy.md#cloudflare).

## The audit log

Dashboard > Audit log keeps who did what and when: bans, deletions, reports, changes of a file. To hear about the serious ones, set up [notifications](notifications.md).

## About the law

What you have to do when you find illegal material depends on your country, and in many you have to report it. The server doesn't do it for you. Find out who to call before you need it, and fill in Settings > Legal so that people and authorities can reach you.
