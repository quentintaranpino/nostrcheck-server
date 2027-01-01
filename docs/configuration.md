# Configuration

Change settings in the dashboard, under Settings. There is a search box, each field says what it does, and wrong values are caught before saving. Your key confirms it is you before the page opens.

What you change is written to `config/local.json`, which only keeps what is different from the defaults. The defaults are in [`src/interfaces/config.ts`](../src/interfaces/config.ts). If you edit `local.json` by hand, restart the server. The previous version is always in `local.json.bak`.

With [several domains](multi-tenancy.md), a domain can have its own value for most of these. The ones marked *all* are for the whole server. The ones marked *restart* apply after a restart.

A setting like `media.quota.enabled` is this in the file:

```json
{
    "media": {
        "quota": {
            "enabled": true
        }
    }
}
```

## Server

| Setting | Default | |
| --- | --- | --- |
| `server.host` | `localhost` | Your domain, without `https://`. |
| `server.port` | `3000` | *restart* |
| `server.listenHost` | empty | Address the server listens on. The script sets `127.0.0.1`, so that only the local proxy reaches it. Empty is every address. *restart* |
| `server.pubkey`, `server.secretKey` | made on the first start | The server's own Nostr key, in hex. Change both together. |
| `server.updateSource` | GitHub releases | Where new versions are looked for. *all* |
| `server.tosFilePath`, `server.privacyFilePath`, `server.legalFilePath` | `resources/tos.md`, `resources/privacy.md`, `resources/legal.md` | The texts of those pages. |
| `server.statusPage` | empty | Address of the page that says how your server is doing, for the foot of the site. *all* |
| `server.firstAdmin` | empty | Key of the first administrator. The install script writes it. *all* |
| `server.legal.*` | empty | *all* Who runs the server: `entityType` (`individual` or company), `email`, `country`, `jurisdiction`, `company`, `address`, `vat`, `phone`. They fill the legal pages. |
| `environment` | `development` | `production` once you have HTTPS. *all, restart* |
| `autoLogin` | `true` | Everyone who opens the site is an administrator. Turn it off after the [first steps](getting-started.md#first-steps). *all* |
| `multiTenancy` | `false` | Each domain can have its own settings. *all* |

### Backups

All of these are in **Settings > Backups** and are for the whole server. See [backups](backups.md).

| Setting | Default | |
| --- | --- | --- |
| `server.backups.enabled` | `false` | Makes them by itself. |
| `server.backups.every` | `day` | `day`, `week` (on Sunday) or `month` (on day 1). |
| `server.backups.time` | `04:00` | In the time zone of the server. |
| `server.backups.relay`, `server.backups.database`, `server.backups.settings` | `true` | What goes in. |
| `server.backups.files` | `false` | The uploaded files too, never the banned ones. |
| `server.backups.unreviewed` | `true` | Also the files nobody has reviewed. |
| `server.backups.folder` | `backups/` | Where they go. It can't be a folder the server shows to people. |
| `server.backups.daily`, `server.backups.weekly`, `server.backups.monthly` | `2`, `1`, `1` | How many of each stay. |
| `server.backups.minFreeGB` | `10` | Free space to leave. With less it makes no copy. |
| `server.backups.locked`, `server.backups.password` | `false`, empty | Locks them with a password. |

## Modules

Each one is `server.availableModules.<name>.enabled`. One that is off doesn't answer. The switch of the plugins is in Settings > Plugins, the rest in Settings > Modules.

| Module | On by default | |
| --- | --- | --- |
| `nostraddress` | yes | Names like `you@example.com` |
| `media` | yes | Uploads, gallery and moderation |
| `lightning` | yes | Payments to an address here go to the wallet of its owner |
| `register` | yes | New people can get an account, with an address if `nostraddress` is on |
| `frontend` | yes | Every page of the site, also signing in, the dashboard and the settings |
| `relay` | no | Your own Nostr relay |
| `payments` | no | Prices, invoices and balances |
| `plugins` | no | Your own rules |

`admin`, `security`, `domains` and `verify` are always on, whatever the file says. The relay needs a restart to start.

## Database and Redis

| Setting | Default | |
| --- | --- | --- |
| `database.host`, `.user`, `.password`, `.database` | `127.0.0.1` and empty | MariaDB. |
| `redis.host`, `.port`, `.user`, `.password` | `127.0.0.1`, `6379`, `default`, empty | |
| `redis.expireTime` | `300` | Seconds things stay in the cache. *all* |
| `redis.instancePrefix` | empty | A different word for each server, if two of them share a Redis. |

### Environment variables

These win over the file. They are for Docker, where `compose.yml` uses them.

`DATABASE_HOST`, `DATABASE_USER`, `DATABASE_PASSWORD`, `DATABASE_DATABASE`, `REDIS_HOST`, `REDIS_PORT`, `REDIS_USER`, `REDIS_PASSWORD`, `SERVER_LISTENHOST`, `NODE_ENV` (replaces `environment`) and `UV_THREADPOOL_SIZE` (threads for reading and writing files).

## Registration

See [Registration](registration.md).

| Setting | Default | |
| --- | --- | --- |
| `register.minUsernameLength`, `register.maxUsernameLength` | `3`, `20` | |
| `register.minPasswordLength` | `12` | The password is optional. |
| `register.requireinvite` | `false` | Asks for an invite code. |
| `register.invitesPerUser` | `3` | How many each user can make. `0`: only administrators. |
| `register.offerRelay`, `register.offerFiles` | `true` | Offers new users to add your relay and your file hosting to their Nostr lists. |
| `register.addresses.relays` | `true` | An address also says the relays of its person. |
| `register.addresses.ownRelay` | `false` | Says yours for the ones without a list. |
| `register.assistants` | `true` | AI assistants can ask at `/mcp` whether a name is free and what it costs. |
| `register.addresses.domainKey` | empty | Key of `_@example.com`, npub or hex. Empty: the key of the server. |
| `register.addresses.reserved` | `admin`, `support`... | Names nobody can register. |

## Files

See [File hosting](file-hosting.md).

| Setting | Default | |
| --- | --- | --- |
| `media.maxMBfilesize` | `100` | Largest file, in MB. Raise the limit of your proxy too. |
| `media.maxInputPixels` | `200000000` | Largest image, in pixels. The dashboard shows it in megapixels. |
| `media.allowPublicUploads` | `true` | Off: only people with an address here can upload. |
| `media.returnURL` | empty | Start of the links given after an upload. Empty: this server. |
| `media.useCDNPrefix` | `false` | Links start with `cdn.` and your domain. |
| `media.cdnCacheSeconds` | `3600` | How long a CDN in front can keep a file that was deleted. |
| `media.reports.enabled` | `true` | Accepts reports of files. |
| `media.quota.enabled` | `false` | Limits the storage of each key. *all* |
| `media.quota.anonymousGB`, `media.quota.registeredGB` | `0.5`, `1` | Free storage without and with an address. A domain can have its own `registeredGB`, for example more on one that is paid. Whoever has addresses on several gets the highest. |
| `media.quota.pricePerGbMonth` | `500` | Sats for each extra GB and month. |
| `media.quota.maxPaidGB` | `100` | Most that one person can buy. `0`: none for sale. |
| `media.transform.enabled` | `true` | Resizes what is sent to `/media`. |
| `media.transform.media.image.width`, `.height` | `1280`, `960` | |
| `media.transform.media.video.width`, `.height` | `720`, `480` | |
| `media.transform.media.undefined.width`, `.height` | `640`, `480` | Anything else. |
| `media.transform.avatar.width`, `.height` | `400`, `400` | |
| `media.transform.banner.width`, `.height` | `900`, `300` | |
| `media.mediainspector.enabled` | `false` | A model looks at each upload, see [Moderation](moderation.md). |
| `media.mediainspector.type` | `local` | `llm`: an AI model also gives its opinion. `remote` is the inspector of older versions. |
| `media.mediainspector.local.modelName` | `quentintaranpino/nsfw-image-classifier` | From Hugging Face. |
| `media.mediainspector.local.strictness` | `0` | From 0 to 0.5. Higher marks more files as unsafe. |
| `media.mediainspector.llm.endpoint`, `.model`, `.apikey` | empty | The AI model. |
| `media.mediainspector.llm.dailyLimit`, `.guide` | `1000` | Questions a day, and what it is asked. |
| `media.mediainspector.remote.endpoint`, `.apikey`, `.secretkey` | empty | |

## Storage

*all, restart*

| Setting | Default | |
| --- | --- | --- |
| `storage.type` | `local` | `local` or `remote` (S3). |
| `storage.local.mediaPath` | `files/` | Ends with a slash. |
| `storage.local.tempPath` | `tmp/` | Where uploads are processed. |
| `storage.remote.endpoint`, `.bucketName`, `.region` | region `auto` | `auto` is for Cloudflare R2. |
| `storage.remote.accessKeyId`, `.secretAccessKey` | | |
| `storage.remote.s3ForcePathStyle` | `true` | |

## Relay

See [Relay](relay.md).

| Setting | Default | |
| --- | --- | --- |
| `relay.description`, `relay.contact` | | What apps show about the relay. |
| `relay.url` | empty | Address shown to people. Empty: `wss://relay.` and your domain. |
| `relay.language_tags` | `en`, `es` | |
| `relay.tags` | empty | Allowed tags besides the standard ones. Empty: any. |
| `relay.announcedVersion` | empty | Version told to other relays. Empty: the real one. |
| `relay.isolated` | `false` | Each domain's relay only shows its own events. |
| `relay.readyNotes` | `true` | Brings what other relays have of the notes of your people, so they open at once. *all* |
| `relay.workers` | `2` | Fewer than the cores of the machine. *restart* |
| `relay.memoryDays` | `90` | Days of events kept in memory when the relay answers from MariaDB. *restart* |
| `relay.dmMaxPerDay` | `1000` | Old direct messages (NIP-04) per author. `0`: no limit. |
| `relay.feedHiddenTags` | `nsfw`, `nsfl`, `porn`, `xxx` | Notes with them stay out of the web pages. |
| `relay.feedHideSensitive` | `true` | And the ones their author marked as sensitive. |
| `relay.storage` | `lmdb` | `lmdb` with a copy in MariaDB, or `lmdb-only`, which a new server sets by itself. See [Relay](relay.md#where-the-events-are-kept). *restart* |
| `relay.lmdb.path` | `data/relay-lmdb` | On a local disk. |
| `relay.lmdb.minFreeMB` | `2048` | With less free space the relay stops taking events. |

Limits, under `relay.limitation`:

| Setting | Default | |
| --- | --- | --- |
| `auth_required` | `false` | Only members get in, to read or to write. |
| `restricted_writes` | `false` | Everyone reads, only members write. |
| `max_message_length` | `256000` | In bytes. *restart* to raise it |
| `max_subscriptions` | `200` | Per connection. |
| `max_filters` | `100` | Per subscription. |
| `max_limit` | `1000` | Events per filter. |
| `max_subid_length` | `100` | |
| `max_event_tags` | `2000` | A list of people has one tag for each of them. |
| `max_content_length` | `65536` | In characters. |
| `min_pow_difficulty` | `0` | Proof of work asked of each event. |
| `created_at_lower_limit` | `94608000` | Oldest event, in seconds. Three years. |
| `created_at_upper_limit` | `300` | How far in the future, in seconds. |

`relay.lmdb.pageSize`, `maxCursors`, `shadowSample` and `filterSample` are for measuring. Leave them.

## Payments

See [Payments](payments.md). *all*, except the prices.

| Setting | Default | |
| --- | --- | --- |
| `payments.LNAddress` | empty | Lightning address where payments arrive. Without it there are no invoices. |
| `payments.paymentProvider` | `lnbits` | `lnbits` or `nwc`. |
| `payments.paymentProviders.nwc.url` | empty | Connection string of the wallet. |
| `payments.paymentProviders.lnbits.nodeUrl`, `.readKey` | empty | Address of LNbits and its invoice key. |
| `payments.satoshi.registerMaxSatoshi`, `.registerMinSatoshi` | `1000`, `1` | What the shortest and the longest name cost. Maximum `0`: free. |
| `payments.satoshi.mediaMaxSatoshi` | `1000` | What the largest file costs. `0`: free. |
| `payments.satoshi.balanceMaxSatoshi` | `0` | Most a user can have as balance. `0`: no deposits. |
| `payments.allowUnpaidUploads` | `true` | Takes the file first and locks it until it is paid. |
| `payments.sendMessageToPubkey` | `false` | Sends the invoice by DM. |
| `payments.invoicePaidInterval` | `60` | Seconds between checks for payments. |

## Security

*all*. The four limits need a *restart*.

| Setting | Default | |
| --- | --- | --- |
| `security.maxDefaultRequestMinute` | `300` | Requests per minute and visitor. Too low locks you out too. |
| `security.media.maxUploadsMinute` | `10` | |
| `security.register.maxRegisterDay` | `2` | Finished registrations per day. |
| `security.register.maxFreeRegisterMonth` | `5` | Free addresses for each connection in 30 days. `0`: no limit. |
| `security.doubts.enabled` | `true` | Looks for addresses in doubt, see [Moderation](moderation.md#checking-people). |
| `security.doubts.type`, `.relays`, `.llm` | `local` | Who looks, the other relays it asks, and the AI model. |
| `security.relay.maxMessageMinute` | `600` | |
| `security.relay.maxMessageBurst` | `300` | Messages at once before the limit per minute counts. |
| `security.cloudflare.enabled` | `false` | Blocks banned addresses at Cloudflare. See [Reverse proxy](reverse-proxy.md#cloudflare). |
| `security.cloudflare.apiToken`, `.accountId` | empty | |
| `security.cloudflare.listName` | `nostrcheck_banned` | It is created for you. |

## Notifications

See [Notifications](notifications.md). *all*

| Setting | Default | |
| --- | --- | --- |
| `notifications.enabled` | `true` | |
| `notifications.webhook.url`, `.secret` | empty | |
| `notifications.events.csam_report`, `.illegal_report`, `.banned_hash_reupload`, `.banned` | `true` | What you are told about. |
| `notifications.retries`, `.timeout` | `3`, `10000` | Attempts, and milliseconds to wait. |
| `notifications.maxPerMinute` | `20` | |
| `notifications.dedupeWindow` | `300` | Seconds in which a repeated one is ignored. |

## Logs

*all, restart*

| Setting | Default | |
| --- | --- | --- |
| `logger.minLevel` | `"4"` | `2` debug, `3` info, `4` warning, `5` error. |
| `logger.logPath`, `logger.filename` | `logs/`, `nostrcheck-api` | |
| `logger.fileSize`, `.fileInterval`, `.fileCompress` | `10M`, `1d`, `gzip` | When a new file is started. |
| `logger.memoryLogSeconds` | `300` | Seconds between the lines about memory. |
| `logger.sendDM`, `logger.sendPubkey` | `false`, empty | Sends errors by DM, to the server's own key if you don't give another. |

`session.maxAge` is how long you stay signed in when you ask to be remembered, `3600000` milliseconds by default. `session.secret` is made for you: keep it private, and changing it signs everybody out.

## Appearance and pages

What each thing does is in [Your site](your-site.md). Themes, colors, fonts, logos and the cover are easier to choose in Settings > Appearance, which draws them. They are `appearance.siteName`, `theme`, `accentColor`, `sectionColors`, `background`, `fonts`, `corners`, `colorMode`, `homeCover`, `homeSections`, `homeBlockText`, `galleryLayout`, `galleryHours`, `relayLayout`, `relayOrder`, `directoryLayout` and `directoryOrder`.

Each page has a title, a description and `noindex`, which asks search engines to leave it out. They are in Settings > Pages, and in the file under `appearance.pages`. Three words in brackets are replaced by their value: `{server.host}`, `{appearance.siteName}` and `{media.maxMBfilesize}`.

Register, Gallery, Upload, Directory, Relay, Docs, Tools and the converter can also be turned off there (`enabled`). That page and its links leave the site, and what it was for goes on working from apps. To stop the service too, turn off its module.

## Plugins

`plugins.path` is the folder of your own plugins, `plugins` by default. The settings of each one are under `plugins.list`, and are changed in Settings > Plugins. See [Plugins](plugins.md).
