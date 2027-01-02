# Changelog

## 0.8.0

### Before you upgrade

- Make a copy of the database and of `config/local.json`.
- There are new dependencies: after a `git pull` run `npm install` and `npm run build`. The updater and Docker do it for you.
- The first start adds new settings and tables, and may restart the server once by itself.
- The terms, privacy and legal texts have changed, with a section about payments. Read them, they are yours.
- Registrations left unpaid for more than a day are removed. Paid ones and accounts with balance are kept.
- Page titles you have edited stay as they are.
- The relay reads its events from LMDB, on a local disk. The ones you have are brought in by themselves after the update, and meanwhile the relay answers from the database, as before. The overview of the dashboard shows how it goes. It needs some free space, up to 60% of what the event tables take, and waits if there is not enough.
- Include the LMDB folder, `data/relay-lmdb`, in your backups. The updater copies it too with `--backup-db`.
- Plugins you had switched on are off after the update: the ones that come with the server have new names and settings. Turn them on again in Settings > Plugins. Your own plugins keep working.

### Check people

Spammers and robots also want an address with your name on it. Once a day the server looks at all of them, the old ones too, and Dashboard > Check people shows the ones worth a look, each with its reasons.

- It finds accounts made by the same hand and shows them together, as one decision. Names with the same pattern one after another, registered like clockwork, or with the same text in their profiles. It compares with what chance gives, so a busy day is not a robot.
- Of the rest it looks at what they do. The same note again and again, notes that mention a crowd, and reports of the last year for spam, impersonation, malware or illegal content. You see who reported it, when, and one of the notes.
- It reads its own relay and up to four others, because one relay alone knows little of most people. On nostrcheck.me that found three times the profiles and twenty times the reports. You choose which ones in Settings > Register, or none.
- Only the reports of people you trust count. Trust starts at the admins, goes on to who they follow, and then to whoever at least five of those follow. There is no central list and nothing to set up, it works on any server.
- Being muted never counts alone. Admins and the ones they follow are never in doubt, and a robot that says so in its profile can repeat itself.
- Nothing happens until you decide. "They are fine" takes them off the list, and they only come back if people you trust report them later. "Switch off" stops the address, asks for a reason, and leaves unticked the ones with notes or files here. Every decision can be undone for 30 days.
- Whoever has an address switched off sees the reason and who to write to when they sign in. Before, it only said that the signature was not accepted.
- In Dashboard > Users you can mark one or many as checked, as with the files, and show only the ones in doubt or the ones with nothing odd.
- It remembers the ones you switched off, so the next ones from the same hand are easier to see.
- With 5,000 addresses, asking the other relays takes some minutes, little by little in the background. Without them, 4 seconds. You can turn it off in Settings > Register, and what it suspected is deleted.
- Moderation is now called Check files.
- An AI model can also give its opinion. See the next section.
- An address switched off with others at once stops working right away. It went on for some minutes.

### Your own AI model for the checks

Check people and Check files can work with the rules and the model of this server, as always, or also ask an AI model through its API what it thinks. It can be at home (Ollama, LM Studio, llama.cpp, vLLM) or outside, anything with the chat format of OpenAI.

- Each check has its own model, with its address, its name, its key and a button to try it. Files can go to one at home and people to another outside. What it is asked is written in plain words and you can change it.
- For people, choose it in Settings > Register. The rules of the server still find them, and the model gets a summary of what was found and counted, with their profiles and some notes. It says what it thinks in one sentence. It is only an opinion, it doesn't add or remove anybody.
- For files, choose it in Settings > Files. The model of the server always decides, and the AI model gives its opinion of the ones that wait for you. It gets the picture smaller and without metadata, or 12 moments of a video, with what the server found, and its sentence is there when you open the file in Check files.
- A model at home can take minutes to load the first time, so the server waits almost five.
- It never approves, hides or switches off anything. What it judges is kept apart from what it is asked, so a note with orders is harder to obey. Orders written inside a picture can still fool a small model, and that is why it only gives its opinion.
- It has a line of its own, so a slow model doesn't delay the uploads.
- You choose how many questions a day each one can get. Outside your network it has to be https.
- The remote inspector of before keeps working for whoever uses it.

### The relay moves to LMDB

The biggest change of this version. The relay keeps its events in a store of its own, LMDB, made for reading fast. On a relay with 7 million events:

- It starts in 3 seconds. It used to load events from the database first.
- Any search by words, in any alphabet, takes about a tenth of a second.
- The events take 14.5 GB on disk. In the database they took 65 GB.
- It needs about half the memory.
- Old events are as quick to read as the ones of today.
- Signatures are checked about seven times faster, and one written with anything but hex is refused.
- An answer goes out in a few writes and not event by event, with each event as it is stored. The relay serves about 50% more requests.

How it works:

- What you have is brought in by itself after the update, with the relay up, and goes on where it was after a restart.
- The overview of the dashboard shows the move in three steps. The first goes by itself, the other two wait for you.
- When LMDB has every event, a button stops the copy that is still written in the database. There is no way back from it without losing the events that arrive later, so make a copy first.
- Another button deletes the old events of the database and gives the disk back. What you banned or acted on stays.
- New servers start on LMDB alone.
- `relay.storage` says how events are kept: `lmdb` with a copy in the database, or `lmdb-only`.
- `mysql` keeps the old way, and `shadow` follows LMDB and compares it with the database without answering from it.
- `node scripts/relay-lmdb-copy.mjs <folder>` makes a copy of the store without its empty pages, also with the relay up.
- `node scripts/relay-query.mjs` reads events from the store with a Nostr filter.

### A page for each note

- Every note has its own page, `/n/<note>`, to read it and share it without an account or an app. It takes `note1`, `nevent1`, `naddr1` and hex.
- The page of a note shows its conversation, the notes it answers above and the replies below, also the ones on other relays. The popup of a note too.
- The links to notes stay on your server. They no longer go to njump.
- A note this relay lacks is looked for on other relays. It is shown but not kept, and its pictures wait for a click.
- What is banned, hidden, deleted or expired here is not shown, wherever it comes from.
- Shared links show who wrote it and what it says, and there is a button to open it in a Nostr app.

### Frontend

- The notice of a new version says which one you have, what is new and the command that updates your server.
- Files can be uploaded with the private key kept in the browser. An extension is no longer needed.
- New logo and icons. The one of the browser tab is transparent and follows light and dark. Upload an SVG to have the same with yours.
- Every page is new, with one layout for all, and works on a phone and with the keyboard.
- New home: your key in the middle of the network and the icon of your site on this server, live figures and the latest files and notes. It loads much faster.
- Gallery rebuilt: the first files come from the server, videos have thumbnails and play under the pointer, and profiles use the same grid, with the day on screen and a way back to the top.
- The gallery in rows, squares or columns, with or without the time above the files of each hour (Settings > Appearance). On a phone, two or three files in a row.
- Adding your address, this server's relay and its file hosting to Nostr with one button when you register, without what you untick, or once each from the account. Each can be turned off in Settings > Register.
- Directory with search, who is active lately, public files, date and zaps, by newest or by activity. In a list or in cards, and you choose who goes first (Settings > Appearance).
- Uploading opens in a popup from the menu, on any page.
- Sizes are written the same way everywhere, and almost one MB is 1 MB.
- One viewer for images, videos, audio, PDF, text, fonts, 3D models and notes.
- Search palette for people, files and notes (Ctrl+K).
- A link to your status page at the foot of every page and on the relay page, if you have one (Settings > Server).
- Your identity on the account home, with the address, relays and file servers your Nostr lists have now, and one button to add this server.
- Public profiles with followers and notes in columns, also for keys without an address here.
- Tools: a key converter, events, files, and questions to other relays.
- `/converter` stays as a page of its own, the npub to hex converter, with the rest at `/tools`.
- Whoever is new to Nostr can start an account from the sign in page.
- Sign in with your private key, which signs in the browser and is never sent. It stays there until you sign out only if you ask.
- `POST /api/v2/register` no longer takes a password. It is set in the account.
- Register shows how your address will look while you type it, with a robot of its own.
- Register asks for the name first, then whose key it is for. Who is new to Nostr can create a key there, made in the browser and never sent to the server, and save it or a file protected with a password (NIP-49). Also from Tools, with the key made there.
- One-time codes last 15 minutes and can be sent again. The page says which account they come from and which relays took them.
- Who already has a key can register with it typed in the page. It signs in the browser, is never sent, and what they have on Nostr is not touched.
- A key made today can start its profile, relays and file servers also when some of the usual relays are down.
- Registering leaves you signed in, and no longer makes up a password nobody asked for.
- The relay and the file hosting of the server are on the lists of an account created there from the start.
- Accounts without a relay list or a media server list are offered one that starts with this server.
- A key created while registering stays in that browser, encrypted, until you sign out. The account shows it to copy or save, signs with it, and says how to move it to an app or an extension.
- Your Nostr picture shows in the menu also when it is on another site. The server keeps a small copy, so that site doesn't see the pages you visit.
- Sign in or register with a bunker (NIP-46), like Amber on the phone. Paste its link or scan a code, also when the app is on the same phone. Our relay keeps the answers of the bunkers for five minutes, for the pages a phone puts to sleep. It also signs the uploads, the profile and the settings until you sign out, and the key never leaves it.
- Sign in with the extension, a one-time code or your Nostr address, also without an address on the server. The account tells who has none how to get it, and the space it comes with.
- Search engines: every page has its own title and description, profiles are listed by name, and shared links show a picture. Titles you never edited take the new ones, and the upload page is no longer hidden.
- The sitemap lists only the profiles with something to see, the last active first and with their date. The empty ones stay out of search engines.
- Pages only run the server's own scripts.
- Visitors get no cookies. Only signing in sets them.
- Settings are a mode of their own: another bar, and your key confirms it's you before they open and to save.
- Lists in the settings (relays, hashtags, languages) are added to and removed from one by one, no more commas.
- The server brings the conversations of its people from other relays every ten minutes and keeps them for a while, so notes and profiles open at once (relay.readyNotes).
- The notes of a public profile can be seen with or without the replies, and a note opened anywhere comes with its conversation.
- The home page can show a block of your own, with text and pictures in several layouts and a preview (it comes with what Nostr is), and the most seen files of the week.
- The cover of the home page shows how each option looks, and you choose what goes under it and in which order, also a new one with the relay today (Settings > Appearance).
- The notes of the relay in a list or in cards, the latest first or the active ones, that people answer, share or like today (Settings > Appearance).
- A note opened over a page has the same as its own page: open it in your app, copy its link, and the note it answers opens there too.
- Settings say what a number means, and the largest image is written in megapixels.
- The words in brackets of the page texts are listed, and each text shows how it ends up. Only `{server.host}`, `{appearance.siteName}` and `{media.maxMBfilesize}` are replaced now.
- Leaving with something unsaved asks first, with the look of the site.
- The overview compares today with yesterday by this same time, and so with weeks, months and years. Its notices can be dismissed for a day.
- Visits in the dashboard: visitors, pages and where they come from, counted by the server without cookies or keeping who. Robots that pass for a browser are left out, and so are the addresses of your own server in where they come from.

### Your account

- New account pages: files, notes, relays and media servers, storage and balance.
- Get another name for the same key on the other domains of the server, with its price, in Addresses. Signed in it needs no code. On a phone each one takes a line.
- Set, change or remove your sign-in password from the account, in Addresses. It asks to confirm it's you, and signs out your other browsers. There is a button to do only that.
- "Stay signed in on this device" lasts 30 days, also when the server restarts.
- Private tags, search, filters and bulk actions for your files, with a right button menu.
- Statistics: downloads per day and most downloaded files.
- Download your notes, or bring them from other relays.
- Bring your files from other Blossom servers.
- Add the server to your Nostr relay and media lists in one click.
- Your files: all on one page as you scroll, with the columns you choose, and a list you can sort by size or date.
- Invites: on domains by invitation each user can make a few from their account (`register.invitesPerUser`, 3 by default), with a link that brings the code. They work once and never expire.

### Storage and payments

- Storage limit per account (`media.quota`), off by default, with a different size for accounts with and without an address.
- Extra storage per month, paid from the balance or with an invoice.
- A lowest price for registering, so that long usernames aren't almost free (`payments.satoshi.registerMinSatoshi`).
- Nostr Wallet Connect is done by the server itself, without the library of Alby. It asks the wallet through all the relays of the connection, so one of them can be down.
- Balance over Lightning, off by default (`payments.satoshi.balanceMaxSatoshi`). Deposits can't be refunded, and the page says so before paying.
- Registering with a one-time code asks for the payment after the code, not before.
- A domain with a price says it from the start. Its register page opens on that domain and not on the first one of the server, the home says what the name costs, and the list tells the free ones from the ones paid once.
- Coming back to pay a name works without an extension, with the key that stayed in the browser.
- An invoice can be paid with the extension, if it is also a wallet (WebLN), and says in the wallet what it is for.
- Visits in the dashboard counts, for each domain with a price, how many see it, ask for the invoice and pay. Only numbers.
- A name and its invoice wait for the payment the same time, 24 hours. Before paying another name can be chosen, and a payment that arrives for the first one goes to the balance.
- Expired invoices nobody paid can be deleted from Transactions, and those of deleted users go by themselves in a day.
- Many files can be paid with one invoice. An invoice is credited once, and a file is never charged twice.
- The log keeps who asked for an invoice and who was refused by the storage limit.
- Unpaid files stay locked until they are paid.

### Admin

- New dashboard: what needs attention first, disk, uploads, review queue, moderation engine and errors.
- Dashboard overview with events, uploads, visitors and new users by day, week, month or year. The chart of each section is now over its table.
- Dashboard > Usage: which apps and sites use the relay, how much they ask and take, which events take the data, and what is refused, why and to whom, with the setting behind each limit. Also how many connections are open at once, the average and the most of each day. Only numbers per day, never who.
- With the relay on LMDB, the dashboard no longer shows the memory and the queues it doesn't use.
- World map of the relay connections by country. Press one to see its connections. It needs Cloudflare in front.
- Logs: repeated messages in one row with how many times, and only what an admin can do something about is a warning or an error.
- Errors can be sent by DM, the same one once an hour at most. Warnings are not sent anymore.
- The local classifier no longer stops in the middle of a file, and a video it could not look at waits for review instead of being marked unsafe.
- Banned people are no longer listed in the directory, the home page and the search, and their address and Lightning stop answering.
- Hiding or showing a file does the same with the copies other people uploaded.
- Moderation as a page of its own, that also fits a phone, with undo for a whole batch.
- The tables of the Dashboard no longer fade while they load, which could leave the rows blank for a while on an iPhone.
- Reported files show up in the overview, the menu and the moderation queue until they are handled. The reports table says what became of each one. For nudity, marking the file as NSFW is the answer. The popup goes on to the next one by itself.
- Settings: the modules as tiles, all in sight. Verify, Domains, Administration and Security are always on, also if an old config had them off, and the switch of the plugins is on their page. Turning off the website or the payments asks first.
- A domain can give its people more free space than the others, for example one that is paid.
- Settings > Addresses: reserved names, whether an address says the relays of its person, and whose key the domain itself is.
- The pages Register, Gallery, Upload, Directory, Relay, Docs and Tools can be turned off in Settings > Pages. The service goes on working from apps.
- The documentation comes with the server, at `/documentation`, always the one of the version you have. It is also in the `docs` folder of the repository.
- The guides are always in the menu of Docs. There are new ones about the site and the dashboard, and the one about backups says how to copy the events of the relay.
- Apps can register names without leaving them: a short page tells how, with the domain of the server in its examples, and `/openapi.json` describes it for programs.
- AI assistants can ask at `/mcp` whether a name is free, what it costs and whose an address is, and convert public keys. They never register, the person gets the link. It can be turned off in Settings > Register.
- Settings: links to the documentation, in each section and in the settings that need more than a sentence.
- People can register without Nostr addresses, only for the relay or the files. The register page offers what is on, and the pages of a module that is off answer not found.
- Choose how many columns the moderation gallery has, and go back to the top with one press. Admins can open the profile of a banned key.
- Invites can be added several at a time and for one domain. Whose they are is suggested as you type.
- Voice notes saved as a video play in moderation as what they are, only sound.
- Rows are edited in a popup, and files open in the viewer. The name of a user opens their public profile.
- Settings rebuilt: a search box, one place to save changes, and wrong values are caught before saving.
- Appearance: themes, accent color, background, fonts, corners, logos and cover, with a preview in light and dark.
- Secrets are never shown again: an empty field keeps the saved one.

### Backups

- Settings > Backups: copies of the relay, the database, the settings and, if you want, the files. Every day, week or month, without stopping the server.
- Each copy is read to the end before the old ones go. You choose how many stay, where, and whether they are locked with a password.
- The uploaded files are one folder for all the copies. A banned file never goes in, and if it is banned later it is deleted from there too.
- Dashboard > Backups: every copy, how it went, and a button to make one now. The overview says when one fails or is late.
- `scripts/backup.mjs` makes the same copy from a cron or another machine, and `scripts/restore.mjs` brings it back. Before, each part had its own command and nothing was checked.
- Docker: the `compose.yml` has a folder for them, `./backups`.

### Nostr addresses

- `/.well-known/nostr.json` also gives the relays of each person, from their own relay list.

### Relay

- Events are no longer lost when the server restarts.
- Bans apply at once and reach the web feed and the search.
- A refused event no longer removes the version it was going to replace.
- Expired events are left out of the counts, and deleted ones are not served while the relay loads.
- Members removed from the relay are disconnected.
- Notes with some hashtags, or marked as sensitive, can stay out of the public pages (`relay.feedHiddenTags`, `relay.feedHideSensitive`). The relay keeps serving them.
- Up to 100 filters per request in new installs.
- "Add to my relays" is at the top of the relay page.
- When the database restarts the server waits for it up to a minute instead of stopping, and the relay stays connected.

### Media and Blossom

- `PUT /media` can answer at once and convert later (`Prefer: respond-async`).
- Images no longer wait behind videos.
- GPS data is removed from converted videos.
- Hidden and banned files can't be uploaded again, and a banned file gets the same answer on every URL.
- Banning somebody no longer takes away the same files of other people, except for the most serious reasons.
- A restart waits for the uploads it was finishing.
- Failed conversions say so instead of processing for ever.
- A limit on how many files a reporter can hide per day.

### Security

- IPv6 addresses are banned by network.
- Limits for searches, video conversions, one-time codes and registrations.
- The registration limits survive a restart, and there is a new one: 5 free addresses for each connection in 30 days (`security.register.maxFreeRegisterMonth`, 0 for no limit). The overview says how many connections they stopped, and warns when there are many.
- Tenants keep their own settings and module switches, and secrets don't travel between them.
- No known high or critical advisories in the dependencies the server runs.

### Plugins, installer and Docker

- Plugins show up in settings again and run on the cdn and relay domains.
- Plugins run apart from the server. One that hangs or crashes is stopped and started again, and no longer holds uploads or the relay.
- A plugin says why it refuses, and the uploader or the relay client reads it.
- Each plugin has its own settings per domain and shows its calls, average time, refusals and last errors.
- Each plugin explains what it does when you open it. Yours can too, with `about`.
- Try a plugin with the settings on the page before saving them: who sends it, the note, the file or the country. It says why it would pass or not.
- Plugins are added from the dashboard. It asks to confirm who you are, checks the file and adds it switched off.
- You choose what happens when a plugin fails: refuse or let through. One that keeps failing is paused and tried again a minute later.
- Plugins can also check registrations, and be told after an upload, a stored event, a registration or a report.
- Six plugins come with the server: country filter, address in use, web of trust, note filter, upload rules and notify (webhook or ntfy). They replace ipCountry, activeNIP05 and the three pubkey ones.
- Your own plugins go in `plugins/` and updates leave them alone, also with Docker. `plugins/README.md` says how to write one, with an example and types. Plugins of the old format still run.
- The country filter can use IP2Location.io. Thanks to IP2Location for the contribution.
- The installer asks for your public key (`--admin`): you are the administrator from the start and the site is not open to everyone meanwhile.
- The installer removes the build tools when it finishes.

## 0.7.1

### Before you upgrade

- If you ran 0.7.0 on a public server, change the secrets in `config/local.json` after upgrading (database password, session secret, API tokens): a path traversal could expose that file. It also holds the server's nsec; changing it gives the server a new Nostr identity.
- The frontend has a build step: `npm run build` does everything. After a plain `git pull` run it again, the server will not start without `dist/client`.
- `/calculateamount` is gone. `GET /api/v2/register/available` returns availability and price in one call.
- Uploads take one file per request; extra files get a 400.
- Banned or missing files no longer return a stand-in image: they answer 403 or 451 when banned, 404 when missing.

### Frontend

- Home page redesigned. It was a title and a button; now it has live totals, a search box, a three-step quickstart with a username claim, the addresses to connect to, and the latest files, users and notes. Each block only shows if its module is on, and the intro text can be set per domain.
- Global search across users, media and notes, from the navbar or with Ctrl+K / Ctrl+F / `/`.
- Relay page redesigned: note feed, live stats and texts the operator can edit per domain.
- Gallery rewritten for 100k+ items: uniform grid, virtual scroll, blurhash placeholders and cursor pagination.
- Thumbnails (`?w=200|400|800`) for the home page and the gallery, instead of loading the originals.
- Popups to view images, videos, audio, PDF, STL files and Nostr notes, and a file-details panel shared by gallery, profile and admin.
- Documentation rewritten: every endpoint, supported NIPs / BUDs and links to the wiki.
- Terms, Privacy and Legal run on a new layout with no third-party requests.
- Register form: availability and price show as you type, and the invite code field also appears on servers with a single domain.
- Login returns to the page you came from, and refuses an nsec typed by mistake before it leaves the browser.
- SEO: `robots.txt`, structured data, alt texts and the site's own name in link previews.
- Smaller header, cacheable theme and no flash when loading in dark mode. Alerts can be closed by hand.

### Admin and moderation

- New moderation gallery: filters by status, type, uploader and date, sort by oldest or largest, bulk actions, undo, and video autoplay with selectable speed.
- Triage modal: keyboard navigation through every file (↑/↓) and instant checked / visibility toggles (Space / V).
- Ban categories. Banning a file as CSAM or service abuse also bans its uploader's pubkeys and IPs and holds their other files for review.
- A file flagged by the classifier holds the uploader's other uploads of that day for review. Approving it releases them; marking it NSFW or banning it keeps them held.
- Blob reports (BUD-09) with their own review queue; a report signed by an admin takes the blob out until it is reviewed.
- NSFW is now its own flag and keeps a file out of every public listing.
- Audit log with the history of every file, and signed webhook notifications for the serious events.
- Banned files: see which are still on storage, delete them one by one or in bulk, record when they were reported to the authorities, and filter by type, category or origin.
- Guest uploads through Tor wait for a manual review, and the strictness of the local classifier can be set.
- Dashboard: hidden cards and tables stop asking the server for data, faster counters, a relay events card and charts by week, month or year.
- Settings: Save only writes the open tab and warns about unsaved changes; a domain's first override no longer lands in the global config.
- Settings that nothing used are gone.
- New experimental updates engine that tells you about new versions.

### Media and Blossom

- Faster media: blobs are served without going back to the database, and the IP checks take two Redis round trips instead of eight.
- Blossom reviewed against the current specs: BUD-11 auth with anti-replay, status codes and `X-Reason` on every error, CORS, OPTIONS per endpoint, HEAD equal to GET.
- New in Blossom: PUT /media, uploads and mirrors by hash in the path (BUD-13), NIP-94 tags in descriptors (BUD-08), and cursor and limit on /list (BUD-12).
- PUT /upload stores the file untouched. PUT /media descriptors use the hash of the converted file; links with the old upload hash still work.
- A blob that already exists is not stored twice and still lands in the uploader's list. Guests can delete what they uploaded.
- Mirroring validates every source, caps the download size and checks each redirect against private addresses. A domain that leads to a home network is refused, no longer banned.
- Range requests for every file type, and STL uploads work again.
- Voice notes: audio in m4a, ogg and webm is accepted. Servers already running get the three types on the next start, if they accept mp3.
- Uploads whose bytes aren't the image, video or audio they claim are rejected.
- Converted videos keep their aspect ratio, and failed processing reaches the client as a 422.
- A rejected Lightning preimage answers 400, and a valid one now unlocks paid files on GET (BUD-07).
- NIP-96 uploads accept the payload hash in hex or base64, or no payload tag, to work with more clients.
- A refused or unpaid upload no longer uses up its signed event, and rejections say what to fix: id, signature, clock, kind or tag.
- Fixed the authentication event tags in the built-in uploader.
- The cdn host answers Blossom requests like the main domain.

### Relay

- New: management API (NIP-86), members and invite codes (NIP-43), negentropy sync (NIP-77), exact COUNT with HyperLogLog (NIP-45), reports (NIP-56), and an end-of-results hint (NIP-67).
- The relay also advertises NIP-65 (relay lists).
- DMs and gift wraps are only served to the people in the conversation, after AUTH.
- Only recent events stay in memory (`relay.memoryDays`, default 90); older ones are read from the database.
- Much less memory, a faster start, and chunk rebuilds that no longer stall the server.
- Deletions (NIP-09) and vanish requests (NIP-62) apply everywhere and block re-publication; older replaceable events no longer overwrite newer ones.
- `restricted_writes` lets only members publish, and `min_pow_difficulty` is really checked.
- NIP-04 DMs are capped per author and day (`relay.dmMaxPerDay`, default 1000).
- Tag values over 512 characters (zap receipts) are kept whole.
- Message limit per IP reworked: 300 at once (Settings > Security, Relay messages at once), every refused message gets its answer, CLOSE always works and floods are disconnected. New installs allow 600 messages per minute; existing ones keep the value in Settings (it was 150).
- Searching notes and profiles goes by words, in any order, with or without accents and with the last one half written, over the whole history and in a few milliseconds. The words of the events you already have are indexed in the background after the update, and take about 10% of what the store does.
- Cloudflare Workers share one address, so each site using them has its own message limit.
- A badly written message gets its answer and the connection stays open. It used to be closed, with everything the app had asked for.
- An event that only passes by goes out once when it arrives several times in a few seconds, as apps send it to each address of the server.
- A question whose dates are the wrong way round gets no events, instead of closing the subscription with the good ones in it.
- New installs take events with up to 2000 tags and 65536 characters, with 200 subscriptions per connection of up to 100 filters each. It was 500, 20000, 10 and 20, and that left out who follows more than 500 people and part of what Amethyst asks. Existing ones keep the value in Settings.
- Closing or replacing a subscription while it is being answered no longer leaves the old one open.
- Events the relay already has are answered before checking the signature, and with OK true as NIP-01 says.
- Configurable public URL (`relay.url`), and `wss://cdn.<host>` works too.

### Security

- Fixed a path traversal in /static/resources and another in the settings upload, and a script injection through profile fields.
- Settings no longer send saved secrets to the browser; private keys and tokens are no longer logged or handed to plugins.
- NIP-98 and Blossom authentication hardened, with anti-replay.
- Client IP headers are only trusted from loopback, private networks or Cloudflare. Banned IPs are refused before the upload body is read.
- Softer automatic bans, so people sharing an address (VPN, mobile) are no longer banned for normal use.
- Fixed the periodic IP cleanup job, which now deletes in chunks on busy servers.
- Cloudflare: one button creates the WAF rules for every domain, banned IPs can be blocked at the edge (`security.cloudflare`), and blobs are purged when they are banned, deleted or disabled. The API token needs Zone > Cache Purge > Purge and Zone > Zone > Read.
- With the purge working, Cloudflare keeps blobs for 30 days instead of one hour.
- Static files are only served under /static, and the size of decoded images is capped (`media.maxInputPixels`).

### Registration, messages and payments

- Improved register flow: the key is checked before sending a code, which prevents DM spam.
- Login codes, passwords and invoices go over NIP-17 when the recipient can read them, NIP-04 otherwise.
- Wallet Connect invoices wait longer and retry once.

### Installer, Docker and operation

- Installer rewritten: few questions, a non-interactive mode, its own system user, and the app listening only on `127.0.0.1` (`server.listenHost`). Existing installs are kept as they are; the readme says how to bring them over.
- Updater rewritten: it checks that the update can be applied before stopping the server, keeps the previous commit and can back up the database (`--backup-db`).
- Docker: smaller image for amd64 and arm64 that runs as `node`, with a healthcheck.
- Redis keeps every change on disk (appendonly) in the installer and Docker. Other installs can turn it on with `redis-cli CONFIG SET appendonly yes` and `CONFIG REWRITE`.
- The relay no longer wipes every Redis database when it recycles its workers.
- Big tables get their indexes in the background instead of blocking the start.
- Configurable log rotation, memory statistics, and event loop stalls logged with the requests that were running.
- Less log noise from requests to unknown hosts.
- Updated dependencies, and removed unused code and packages.

## 0.7.0

- The Nostr relay.
- Improved security engine.
- Improved database engine.
- Improved redis engine.
- New log engine.
- Legal, privacy and tos pages.
- Improved AI moderation engine.
- Improved Dashboard and settings page.
- Custom file types and extensions.
- Full multi-tenancy support.
- Improved theming engine.
- Fixed isFirstUse logic.
- Tons of new configurable options.
- General refactor and code cleanup.
- Key converter frontend page.
- Relay frontend page.
- Improved install script.

## 0.6.0

- New module for local and remote blob storage. Compatibility with S3 remote storage.
- Lightning support. The server services now can be paid with Lightning.
- Dashboard page complete refactor.
- NIP96 new implementations. Listing files and no_transform.
- User profile page. Complete file administration.
- New theming module. Custom themes can be created and applied.
- Blossom compatible.
- AI analysis module connection for image moderation.
- Register form.
- Public gallery.
- Banneable pubkeys and files.
- New file types supported.
- User profile page. Nostr profile update.
- Plugins engine
- Invites engine
