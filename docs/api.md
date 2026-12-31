# API

Every endpoint of the server. The examples use `https://example.com`; put your own domain. The page `/documentation` of your server says which modules it has on.

- [How it works](#how-it-works) and [signing in](#signing-a-request)
- [Media](#media): upload, download, list, delete, report
- [Nostraddress](#nostraddress), [Register](#register), [Domains](#domains), [Lightning](#lightning), [Verify](#verify)
- [Relay](#relay)
- [Payments](#payments)
- [Frontend](#frontend): account, search and preferences
- [Admin](#admin), [Plugins](#plugins), [Security](#security), [Logger](#logger)

## How it works

Paths start with `/api/v2`. Blossom, the relay and `/.well-known` also answer at the root, where Nostr apps look for them.

Bodies are JSON unless it says otherwise. Answers look like this:

```json
{ "status": "success", "message": "..." }
```

With an error, `status` is `error`, `message` says why and the HTTP code is not 200. Blossom endpoints also give the reason in the `X-Reason` header.

| Code | |
| --- | --- |
| 400 | Something is missing or badly written |
| 401 | The request is not signed, or the signature is not valid |
| 402 | It has to be paid first |
| 403 | You can't: banned, module off, or not your file |
| 404 | It isn't here |
| 413 | Too large, or no storage left |
| 415 | That file type is not accepted |
| 429 | Too many requests. Wait a minute |
| 451 | Taken down |

## Signing a request

There are no API keys. You sign each request with your Nostr key, in the `Authorization` header: the word `Nostr`, a space, and a signed event in base64.

**HTTP Auth (NIP-98)**, for everything under `/api/v2`. Kind 27235, with the full address and the method:

```json
{
  "kind": 27235,
  "created_at": 1798372800,
  "tags": [
    ["u", "https://example.com/api/v2/payments/getbalance"],
    ["method", "GET"]
  ],
  "content": "",
  "pubkey": "...",
  "id": "...",
  "sig": "..."
}
```

It is good for 60 seconds, for that address and method, and only once: make a new one for each request.

**Blossom (BUD-11)**, for files. Kind 24242, with what it is for (`upload`, `media`, `get`, `list` or `delete`), the hash of the file and when it expires:

```json
{
  "kind": 24242,
  "created_at": 1798372800,
  "tags": [
    ["t", "upload"],
    ["x", "b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553"],
    ["expiration", "1798376400"]
  ],
  "content": "Upload cat.png",
  "pubkey": "...",
  "id": "...",
  "sig": "..."
}
```

With [nak](https://github.com/fiatjaf/nak) and a key in `NOSTR_SECRET_KEY`:

```bash
AUTH=$(nak event -k 27235 -t u=https://example.com/api/v2/payments/getbalance -t method=GET -c '' | base64 -w0)
curl -H "Authorization: Nostr $AUTH" https://example.com/api/v2/payments/getbalance
```

On the site itself, signing in leaves a cookie called `authkey` that does the same for the pages. `Authorization: Bearer`, from old versions, is not accepted.

Below, *signed* means any key, *user* a key with an address on the server, and *admin* an administrator.

## Media

File hosting, with [Blossom](https://github.com/hzrd149/blossom). These paths are at the root and also under `/api/v2/media`.

| | | |
| --- | --- | --- |
| `PUT /upload` | signed | Stores the file as it is |
| `HEAD /upload` | signed | Asks if it would be accepted, with `X-SHA-256`, `X-Content-Length` and `X-Content-Type` |
| `PUT /media` | signed | Stores it converted for the web |
| `HEAD /media` | signed | The same question for `/media` |
| `PUT /<sha256>` | signed | Stores the file with that hash |
| `POST /<sha256>` | signed | Copies it from another server |
| `PUT /mirror` | signed | The old way to copy: `{ "url": "https://..." }` |
| `GET /<sha256>[.ext]` | | The file |
| `HEAD /<sha256>[.ext]` | | Whether it is here, its type and size |
| `DELETE /<sha256>` | signed | Deletes your copy |
| `GET /list/<pubkey>` | | The files of a key |
| `PUT /report` | | Reports files, with a signed event of kind 1984 as the body |
| `GET /processing/<job>` | | How a conversion is going |

### Uploading

```bash
curl -X PUT https://example.com/upload \
  -H "Authorization: Nostr $AUTH" \
  -H "Content-Type: image/png" \
  --data-binary @cat.png
```

The body is the file, not a form. The answer:

```json
{
  "status": "success",
  "message": "...",
  "url": "https://example.com/b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553.png",
  "sha256": "b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553",
  "size": 184292,
  "type": "image/png",
  "uploaded": 1798372800,
  "blurhash": "...",
  "dim": "1280x960",
  "payment_request": "",
  "visibility": 1,
  "nsfw": 0,
  "nip94": [["url", "..."], ["m", "image/png"], ["x", "..."]]
}
```

`PUT /media` can take a while with a video. With the header `Prefer: respond-async` it answers `202` at once, and `Location` says where to ask. That address is good for 3 hours.

If files have a price, the answer is `402` with the invoice in `X-Lightning`. Pay it and repeat the request with the preimage in `X-Lightning`. [More](https://github.com/quentintaranpino/nostrcheck-server#bud07-payments).

### Downloading

`GET /<sha256>`, with or without extension. It takes `Range`, for videos. For images, `?w=200`, `?w=400` or `?w=800` gives a thumbnail.

`/media/<pubkey>/<file>` and `/media/<name>/<file>` also work, they are the links of older versions.

### Listing

```bash
curl 'https://example.com/list/<pubkey>?limit=20'
```

The newest first, as a list of the same objects an upload gives. For the next page add `cursor` with the `sha256` of the last one. `since` and `until` are dates in seconds. If the request is signed by the same key, its hidden files come too.

`GET /api/v2/media/listpublic?page=0&count=20` gives the public gallery, up to 100 at a time: `{ count, total, page, files }`. `GET /api/v2/media/vanity/<pubkey>` gives the same for one key.

### Hiding a file

`PUT /api/v2/media/<id>/visibility/0` takes it out of the gallery and the lists, `1` puts it back. *Signed* by its owner. `<id>` is the `fileid` of the lists. For many files use [account/files](#frontend).

### NIP-96

For older apps. New ones should use Blossom.

| | | |
| --- | --- | --- |
| `GET /.well-known/nostr/nip96.json` | | What the server accepts |
| `POST /api/v2/media` | signed | Upload, as a form with the field `file`. `media_type` can be `avatar` or `banner` |
| `GET /api/v2/media/<id>` | signed | How the upload is going |
| `GET /api/v2/media?page=0&count=20` | signed | Your files |
| `DELETE /api/v2/media/<sha256>` | signed | |

## Nostraddress

`GET /.well-known/nostr.json?name=<name>`, or `/api/v2/nostraddress?name=<name>`.

```bash
curl 'https://example.com/.well-known/nostr.json?name=quentin'
```

```json
{ "names": { "quentin": "89e14be49ed0073da83b678279cd29ba5ad86cf000b6a3d1a4c3dc4aa4fdd02c" } }
```

`_` is the server itself. Without a name it answers 400, and 404 if nobody has it.

## Register

Step by step, with an example that signs, in [Names from your app](names.md). `GET /openapi.json` describes these endpoints for the programs that read it, and AI assistants can ask at [`/mcp`](names.md#from-an-ai-assistant).

### GET /api/v2/register/available

Whether a name is free, and what it costs.

```bash
curl 'https://example.com/api/v2/register/available?name=maria&domain=example.com'
```

```json
{ "status": "success", "available": true, "name": "maria", "domain": "example.com", "price": 500 }
```

`price` is in sats, `null` if it is free. If the name can't be used, `reason` says why. It replaces `calculateamount`, which is gone.

### POST /api/v2/register

```json
{
  "pubkey": "npub1...",
  "username": "maria",
  "domain": "example.com",
  "password": "optional",
  "inviteCode": "only if the domain asks for it"
}
```

The key can be npub or hex. Two ways:

- **Signed** by that key: the address works at once, or when the invoice is paid.
- **Not signed**: the server sends a code to that key by DM and answers `"otc": true`. Send it to the next endpoint.

```json
{ "status": "success", "message": "...", "otc": false, "payment_request": "lnbc5u1...", "satoshi": 500 }
```

### POST /api/v2/register/validate

```json
{ "otc": "123456", "domain": "example.com", "pubkey": "npub1..." }
```

If the name has a price, `payment_request` and `satoshi` come here, after the code. A name that isn't paid is held for a day.

To know when an invoice is paid ask [payments/invoices](#payments).

## Domains

`GET /api/v2/domains` lists the domains and their rules. No signature needed.

```json
{
  "availableDomains": {
    "example.com": {
      "maxsatoshi": 1000,
      "requireinvite": false,
      "requirepayment": true,
      "freeGB": 1,
      "minUsernameLength": 3,
      "maxUsernameLength": 20
    }
  }
}
```

`GET /api/v2/domains/<domain>/users` lists who is on one:

```json
{ "example.com": [{ "id": 1, "username": "maria", "hex": "..." }] }
```

## Lightning

Where a payment to an address of this server goes.

| | | |
| --- | --- | --- |
| `GET /.well-known/lnurlp/<name>` | | Redirects (302) to the wallet of that person. Also `/api/v2/lightningaddress/<name>` |
| `PUT /api/v2/lightningaddress/<name@wallet.com>` | user | Sets yours |
| `DELETE /api/v2/lightningaddress` | user | Removes it |

## Verify

`POST /api/v2/verify` with a Nostr event as the body says if its id and signature are right. 200 when they are, 400 when they aren't.

```json
{ "pubkey": "...", "result": true, "description": "Valid Event" }
```

## Relay

The relay is a WebSocket at `wss://relay.example.com`, or `wss://example.com/relay`. Over HTTP the same address answers:

```bash
curl -H 'Accept: application/nostr+json' https://relay.example.com
```

which gives its name, limits and supported NIPs (NIP-11).

| | | |
| --- | --- | --- |
| `GET /api/v2/relay/notes?limit=30&before=<time>` | | The last public notes, as on the web page |
| `GET /api/v2/relay/stats` | | `total`, `recent`, and events of each of the last 24 `hours` |
| `GET /api/v2/relay/status` | admin | Connections, countries, memory and queues |

### Relay management

NIP-86. A `POST` to the address of the relay with `Content-Type: application/nostr+json+rpc`, *admin*. The NIP-98 event needs a `payload` tag with the SHA-256 of the body.

```json
{ "method": "banpubkey", "params": ["<hex key>", "spam"] }
```

Methods: `supportedmethods`, `banpubkey`, `unbanpubkey`, `listbannedpubkeys`, `banevent`, `unbanevent`, `listbannedevents`, `blockip`, `unblockip`, `listblockedips`, `allowpubkey`, `unallowpubkey`, `listallowedpubkeys`, `createclaim`, `listclaims`, `deleteclaim`. The ones with *claim* are invite codes for a relay with members.

## Payments

| | | |
| --- | --- | --- |
| `GET /api/v2/payments/invoices/<invoice>` | | Whether it is paid: `invoice.isPaid` |
| `GET /api/v2/payments/getbalance` | user | Your balance in sats, in `message` |
| `POST /api/v2/payments/addbalance` | admin | `{ "id": 12, "amount": 500 }`. The id is the one of the row in Users. A negative amount takes it out |
| `POST /api/v2/payments/paytransaction` | admin | `{ "transactionid": 40 }`. Marks it as paid by the house |

## Frontend

The pages, and what they use. The pages are `/`, `/login`, `/register`, `/gallery`, `/directory`, `/tools`, `/documentation`, `/profile/<name or key>`, `/account`, `/dashboard`, `/settings`, `/tos`, `/privacy` and `/legal`.

| | | |
| --- | --- | --- |
| `GET /api/v2/search?q=<text>` | | `{ users, media, events }`, eight of each at most. From 2 to 64 letters |
| `POST /api/v2/login` | | Signs in on the site with a signed event, name and password, or a code |
| `GET /api/v2/logout` | | |
| `GET`, `POST /api/v2/user/getprefs`, `/setprefs` | user | Preferences of the site, any JSON |

Your account, for the key that signs, with or without an address:

| | |
| --- | --- |
| `GET /api/v2/account` | Files, storage, balance and addresses |
| `GET /api/v2/account/files` | Your files. `q`, `type`, `tag`, `from`, `to`, `min`, `max`, `sort` (`date`, `oldest`, `size`, `smallest`), `page` and `limit` |
| `POST /api/v2/account/files` | `{ "action": "hide", "ids": ["<sha256>"] }`, up to 100. Also `show`, `delete`, and `tag` and `untag` with `tags` |
| `POST /api/v2/account/files/missing` | Which of a list of files are not here |
| `GET /api/v2/account/tags` | Your tags and how many files have each |
| `GET /api/v2/account/events` | All your notes in this relay, one per line |
| `POST /api/v2/account/events` | Brings notes, in the same format |
| `POST /api/v2/account/deposit` | `{ "amount": 1000 }`. Gives an invoice to add balance |
| `POST /api/v2/account/storage/pay` | `{ "gb": 5, "amount": 2500 }`. Pays storage from the balance |
| `POST /api/v2/account/invites` | `{ "address": 12 }`. Makes an invite: `code` and `link` |

## Admin

All of it for administrators. It is what the dashboard uses, so it can change between versions.

| | |
| --- | --- |
| `GET /api/v2/admin/status` | Version, uptime, memory |
| `GET /api/v2/admin/updates` | `currentVersion`, `latestVersion`, `updateAvailable`, `releaseUrl` |
| `GET /api/v2/admin/insights` | The numbers of the overview |
| `GET /api/v2/admin/people?q=<text>` | Finds a user |
| `GET /api/v2/admin/moduledata?module=<table>&offset=0&limit=50` | Rows of a table. Also `order`, `sort`, `search`, `filter` |
| `GET /api/v2/admin/modulecountdata?module=<table>` | How many |
| `POST /api/v2/admin/insertrecord` | `{ "table": "registeredData", "row": { ... } }` |
| `POST /api/v2/admin/updaterecord` | `{ "table": "registeredData", "id": 12, "field": "allowed", "value": 1 }` |
| `POST /api/v2/admin/deleterecord` | `{ "table": "domainsData", "id": 3 }` |
| `POST /api/v2/admin/resetpassword` | `{ "pubkey": "...", "domain": "example.com" }`. Sends it by DM |
| `POST /api/v2/admin/stop` | Saves what is waiting and stops. Docker starts it again, the systemd service doesn't |

Tables: `registeredData`, `filesData`, `lightningData`, `domainsData`, `paymentsData`, `bannedData`, `invitesData`, `ipsData`, `eventsData`, `filetypesData`, `pluginsData`, `auditlogData`.

Moderation:

| | |
| --- | --- |
| `GET /api/v2/admin/mediamoderation` | Files to review |
| `POST /api/v2/admin/moderaterecord` | `{ "table": "filesData", "id": 12 }`. Asks the model again |
| `POST /api/v2/admin/bulkmoderate` | `{ "table", "field", "value", "ids" }`, up to 500 |
| `POST /api/v2/admin/ban` | `{ "table": "filesData", "id": 12, "category": "ILLEGAL", "reason": "...", "deleteContent": false }` |
| `POST /api/v2/admin/recategorizeban` | Changes the category of a ban |
| `POST /api/v2/admin/reports/dismiss` | `{ "ids": [4, 5] }` |

Categories: `CSAM`, `ILLEGAL`, `VIOLENCE`, `QUESTIONABLE`, `SERVICE_ABUSE`, `OTHER`.

Settings:

| | |
| --- | --- |
| `POST /api/v2/admin/updatesettings` | `{ "name": "media.maxMBfilesize", "value": 200, "domain": "global" }`. With a domain, only for it |
| `POST /api/v2/admin/updatesettingsfile` | A logo or an icon, as a form |

With the cookie of the site, these two ask you to confirm your key first. A signed request doesn't need it.

## Plugins

For administrators.

| | |
| --- | --- |
| `GET /api/v2/plugins?domain=<domain>` | The plugins, their settings and how they are doing |
| `POST /api/v2/plugins/reload` | Reads the folder again |
| `POST /api/v2/plugins/test` | `{ "name": "note-filter", "domain": "example.com" }` |
| `POST /api/v2/plugins/add` | `{ "name": "my-rule", "code": "..." }`. It is added switched off |
| `POST /api/v2/plugins/remove` | `{ "name": "my-rule" }` |

How to write one is in [Plugins](plugins.md).

## Security

It has no endpoints of its own. It applies the bans and the limits: 300 requests a minute per visitor at first, 10 uploads, 600 relay messages. The headers `RateLimit-Policy` and `RateLimit` tell you what is left. See [Configuration](configuration.md#security).

## Logger

No endpoints either. The logs are in Dashboard > Logs and in the `logs/` folder. See [Configuration](configuration.md#logs).

## Developing

You need Node.js 20 or newer, MariaDB and Redis.

```bash
git clone https://github.com/quentintaranpino/nostrcheck-server.git && cd nostrcheck-server
npm install
npm run dev        # starts it and reloads when you change something
npm run build      # makes dist/
npm run start      # runs what is in dist/
npm run test
npm run lint
```

The first start writes `config/local.json` and stops. Put the database in it and start again.
