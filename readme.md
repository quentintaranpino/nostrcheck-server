<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="src/pages/static/resources/appearance-server-logo-dark.default.png">
  <img alt="nostrcheck server" height="64" src="src/pages/static/resources/appearance-server-logo-light.default.png">
</picture>
</p>

<p align="center">
Your own Nostr server with addresses, file hosting, a relay and Lightning payments.
</p>

<p align="center">
<img alt="Release" src="https://img.shields.io/github/v/release/quentintaranpino/nostrcheck-server">
<img alt="License" src="https://img.shields.io/github/license/quentintaranpino/nostrcheck-server">
<img alt="Contributors" src="https://img.shields.io/github/contributors/quentintaranpino/nostrcheck-server">
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/images/home-dark.webp">
  <img src=".github/images/home.webp" alt="Home page of a nostrcheck server" width="100%">
</picture>

## About

Nostrcheck server is open source software to run your own Nostr services, for you, your community or anyone. One install can serve several domains, each with its own look and settings, and every part can be turned on or off. [nostrcheck.me](https://nostrcheck.me) runs on it.

- **Nostr addresses (NIP-05).** `name@yourdomain` for your users, with open, paid or invitation-only registration, and Lightning redirects so the address receives zaps too.
- **File hosting.** Blossom, on the server's disk or on S3. It converts images and videos, makes thumbnails and removes GPS data from what it converts.
- **Relay.** Search, counts, negentropy sync, members and invites, and a management API. Direct messages are only served to the people in them. Events are kept in LMDB, made for reading fast.
- **Payments.** Lightning through Nostr Wallet Connect or LNbits, for addresses, files and extra storage.
- **Accounts.** Each user has their files, notes, relays, statistics, storage and balance, and can bring files and notes from other servers.
- **Website.** Home, gallery, directory, public profiles, search, and tools for keys, events and relays. Themes, colors, fonts and logos are changed from the settings.
- **Moderation.** Files are looked at by an AI model that can run on the same server. There is a review page, reports, bans and an audit log.
- **Plugins.** Your own rules for uploads, relay events and registrations: by country, web of trust, words or file types, or a notice on your phone when a file comes in. Writing one takes a file ([how](plugins/README.md)).

## Powered by

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-5FA04E?style=for-the-badge&logo=nodedotjs&logoColor=white)
![Preact](https://img.shields.io/badge/Preact-673AB8?style=for-the-badge&logo=preact&logoColor=white)
![MariaDB](https://img.shields.io/badge/MariaDB-003545?style=for-the-badge&logo=mariadb&logoColor=white)
![LMDB](https://img.shields.io/badge/LMDB-5B3FA0?style=for-the-badge)
![Redis](https://img.shields.io/badge/Redis-D92B21?style=for-the-badge&logo=redis&logoColor=white)
![nginx](https://img.shields.io/badge/nginx-009639?style=for-the-badge&logo=nginx&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-2496ED?style=for-the-badge&logo=docker&logoColor=white)
![FFmpeg](https://img.shields.io/badge/FFmpeg-007808?style=for-the-badge&logo=ffmpeg&logoColor=white)
![Python](https://img.shields.io/badge/Python-3776AB?style=for-the-badge&logo=python&logoColor=white)
![nostr-tools](https://img.shields.io/badge/nostr--tools-7C3AED?style=for-the-badge)
![S3](https://img.shields.io/badge/S3-C46A00?style=for-the-badge)
![Nostr Wallet Connect](https://img.shields.io/badge/Nostr%20Wallet%20Connect-7C3AED?style=for-the-badge)

What changes in each version, and what to do before you upgrade, is in the [changelog](CHANGELOG.md).

## Table of Contents

- [Installation](#installation)
  - [Standalone](#installation-standalone)
  - [Docker](#installation-docker)
- [First steps](#first-steps)
- [Documentation](#documentation)
- [Screenshots](#screenshots)
- [Supported Nostr NIPs](#supported-nostr-nips)
- [Supported Blossom BUDs](#supported-blossom-buds)
- [Supported Lightning LUDs](#supported-lightning-luds)
- [Roadmap](#roadmap)
- [License](#license)

## Installation

There are two ways to run the server: standalone, directly on a Debian or Ubuntu machine, or with Docker. Use Docker if you are not sure which one to choose.

In either case, all parameters can be changed later from the settings page of the administration panel.

### Installation (standalone)

For Debian 12/13 and Ubuntu 22.04/24.04. Run it as root or as a user with sudo. You can read the script [here](https://github.com/quentintaranpino/nostrcheck-server/blob/main/scripts/install.sh). It is downloaded with `curl`, which a minimal Debian doesn't include: `sudo apt update && sudo apt install -y curl`.

```bash
curl -fsSLO https://raw.githubusercontent.com/quentintaranpino/nostrcheck-server/main/scripts/install.sh && bash install.sh
```

It asks for the hostname and your public key, and sets up Node.js, MariaDB, Redis, nginx (for `example.com`, `cdn.example.com` and `relay.example.com`), the local moderation engine, a systemd service called `nostrcheck` and, if you want, Let's Encrypt certificates. Point the three DNS names to the machine first if you want the certificates.

For an unattended install pass everything as flags (`bash install.sh --help` lists them all):

```bash
bash install.sh -y --host example.com --email you@example.com --admin npub1...
```

The server never runs as root. Run as a normal user, the installer puts it in `./nostrcheck-server` and the service runs as that user. Run as root, it creates a system user `nostrcheck` and installs into `/opt/nostrcheck-server`. The app listens on `127.0.0.1` only (`server.listenHost` in `config/local.json`) and nginx is the only way in.

If the server sits behind Cloudflare, add `--cloudflare`: nginx then takes the visitor's address from `CF-Connecting-IP`, for connections that come from Cloudflare's ranges only. Without it nginx drops that header, since anyone can send it, and every visitor would show up with a Cloudflare address.

Running the installer again is safe: it finds the existing install wherever it is and keeps its `config/local.json`, its database, the systemd unit and an nginx site that already has TLS. `--rewrite-nginx` and `--rewrite-unit` replace those two with the current templates and keep a copy of the old ones. An install made as root by an older installer keeps running as root from where it is. To hand it to an unprivileged user:

```bash
sudo systemctl stop nostrcheck
sudo useradd --system --user-group --home-dir /var/lib/nostrcheck --create-home --shell /usr/sbin/nologin nostrcheck
sudo mv /root/nostrcheck-server /opt/nostrcheck-server
sudo rm -rf /opt/nostrcheck-server/.venv    # tied to the old path and user, the installer rebuilds it
sudo chown -R nostrcheck: /opt/nostrcheck-server
sudo /opt/nostrcheck-server/scripts/install.sh --rewrite-unit
```

Files kept outside the install directory have to be given to `nostrcheck` too. In an older `config/local.json`, set `server.listenHost` to `"127.0.0.1"` and restart, unless something other than the local nginx talks to port 3000.

The install log is `/var/log/nostrcheck-install.log`.

To update a standalone install:

```bash
sudo /opt/nostrcheck-server/scripts/update.sh    # or ./scripts/update.sh in your own checkout
```

It pulls the latest code, rebuilds and restarts the service. Configuration, database and files are not touched, and nothing is stopped until it knows the update can be applied. The previous commit is kept as `refs/nostrcheck/pre-update-<date>` and the command to go back to it is printed if anything fails. `--backup-db` dumps the database to `backups/` first. The log is `/var/log/nostrcheck-update.log`.

> Installs from before 0.7.1 have an updater that no longer works. Bring the new one in by hand once, as the owner of the checkout:
>
> ```bash
> cd nostrcheck-server && git checkout -- package.json package-lock.json && git pull --ff-only && ./scripts/update.sh -y --force
> ```

### Installation (docker)

```bash
git clone https://github.com/quentintaranpino/nostrcheck-server.git && cd nostrcheck-server && sudo docker compose up -d
```

The app is published on `127.0.0.1:3000` only: put a reverse proxy with TLS in front of it ([how](https://github.com/quentintaranpino/nostrcheck-server/wiki/Reverse-proxy)); `compose.yml` says how to open the port instead. The container runs as the unprivileged user `node` (uid 1000); `compose.yml` hands `files/`, `config/`, `logs/` and `data/relay-lmdb/` over to it on start, also when they were created by an older, root-running image. With plain `docker run`, do that yourself: `sudo chown -R 1000:1000 files config logs data/relay-lmdb`.

To update a docker install:

```bash
git pull && sudo docker compose pull && sudo docker compose up -d
```

[Video demonstration](https://github.com/quentintaranpino/nostrcheck-server/assets/125748180/dff0933a-0325-4c0b-bad5-5e2702337ea0)

## First steps

If you gave the installer your public key, you are the administrator already and the site is closed to the rest. Sign in with your key, skip steps 3 and 4 and do the others.

Without it (and with Docker) a new server starts open, so that you can set it up: **Auto-login** is on and everyone who opens the site is an administrator. Do this before you tell anyone the address.

1. Set up HTTPS, if the installer didn't do it.
2. Open the site and go to Settings > Server. The server made its own Nostr key pair on the first start: keep a copy of `config/local.json`, where both keys are.
3. In Dashboard > Users add yourself, with your public key and the name you want, and turn **Admin** on for that row. Leave the user called `public` alone: it is the server's own.
4. In Settings > Server turn off **Auto-login**, and sign in with your key.
5. In the same page change **Environment** to Production and restart the server. Production needs HTTPS: without it nobody can sign in.
6. The relay, payments and plugins start turned off. Turn on what you want in Settings > Modules, and the plugins in Settings > Plugins.

The same with more detail, and what to do if you lock yourself out, is in [Getting started](https://github.com/quentintaranpino/nostrcheck-server/wiki/Getting-started).

## Documentation

Your server has its own API docs at `/documentation`. The rest is in the [wiki](https://github.com/quentintaranpino/nostrcheck-server/wiki):

- [Getting started](https://github.com/quentintaranpino/nostrcheck-server/wiki/Getting-started)
- [Updating](https://github.com/quentintaranpino/nostrcheck-server/wiki/Updating) and [backups](https://github.com/quentintaranpino/nostrcheck-server/wiki/Backups)
- [Reverse proxy, HTTPS and Cloudflare](https://github.com/quentintaranpino/nostrcheck-server/wiki/Reverse-proxy)

- [Configuration](https://github.com/quentintaranpino/nostrcheck-server/wiki/Configuration)
- [Registration and invites](https://github.com/quentintaranpino/nostrcheck-server/wiki/Registration), [file hosting](https://github.com/quentintaranpino/nostrcheck-server/wiki/File-hosting), [relay](https://github.com/quentintaranpino/nostrcheck-server/wiki/Relay) and [payments](https://github.com/quentintaranpino/nostrcheck-server/wiki/Payments)
- [Moderation](https://github.com/quentintaranpino/nostrcheck-server/wiki/Moderation) and [notifications](https://github.com/quentintaranpino/nostrcheck-server/wiki/Notifications)
- [Several domains](https://github.com/quentintaranpino/nostrcheck-server/wiki/Multi-tenancy)
- [Plugins](https://github.com/quentintaranpino/nostrcheck-server/wiki/Plugins)
- [API](https://github.com/quentintaranpino/nostrcheck-server/wiki/API-Documentation)

## Screenshots

### Register

<img src=".github/images/register.webp" alt="Register page, with a preview of the Nostr address" width="100%">

### Tools

<img src=".github/images/tools.webp" alt="Key converter and Nostr tools" width="100%">

### Appearance settings

<img src=".github/images/appearance.webp" alt="Appearance settings with the themes and a preview" width="100%">

### Modules

<img src=".github/images/modules.webp" alt="Modules of the server, each one with its switch" width="100%">

## Supported Nostr NIPs

- [x] NIP01 - Basic protocol flow description
- [x] NIP02 - Follow List
- [x] NIP04 - Encrypted Direct Message (deprecated, NIP17 preferred)
- [x] NIP05 - Mapping Nostr keys to DNS-based internet identifiers
- [x] NIP07 - window.nostr capability for web browsers
- [x] NIP09 - Event Deletion Request
- [x] NIP11 - Relay Information Document
- [x] NIP13 - Proof of Work
- [x] NIP14 - Subject tag in Text events
- [x] NIP17 - Private Direct Messages (relay side: served only to their recipients)
- [x] NIP19 - bech32-encoded entities
- [x] NIP40 - Expiration Timestamp
- [x] NIP42 - Authentication of clients to relays
- [x] NIP43 - Relay Access Metadata and Requests
- [x] NIP44 - Versioned Encryption
- [x] NIP45 - Event Counts
- [x] NIP47 - Nostr Wallet Connect (NWC)
- [x] NIP48 - Bridged Events
- [x] NIP50 - Search Capability
- [x] NIP56 - Reporting
- [x] NIP59 - Gift Wrap
- [x] NIP62 - Request to Vanish
- [x] NIP65 - Relay List Metadata
- [x] NIP67 - EOSE Completeness Hint
- [x] NIP70 - Protected Events
- [x] NIP73 - External Content IDs
- [x] NIP77 - Negentropy Syncing
- [x] NIP78 - Arbitrary custom app data
- [x] NIP86 - Relay Management API
- [x] NIP94 - File Metadata
- [x] NIP96 - HTTP File Storage Integration (deprecated, Blossom preferred)
- [x] NIP98 - HTTP Auth
- [x] NIPB7 - Blossom

## Supported Blossom BUDs

- [x] BUD01 - Server requirements and blob retrieval
- [x] BUD02 - Blob upload and blob descriptor
- [x] BUD04 - Mirroring blobs (unrecommended upstream, use BUD13 POST /<sha256>)
- [x] BUD05 - Media Optimization
- [x] BUD06 - Upload requirements
- [x] BUD07 - Payment required
- [x] BUD08 - NIP-94 tags in blob descriptors
- [x] BUD09 - Blob Report
- [x] BUD11 - Nostr Authorization
- [x] BUD12 - Blob list and delete
- [x] BUD13 - Upload and mirror by hash path. `blossom:` sources resolve `xs` hints, and `as` only through kind 10063 server lists already stored on this server's relay

### BUD07 payments

When the payments module is enabled, an unpaid file answers `402 Payment Required` with:

- `X-Lightning`: a BOLT11 invoice for the file.
- `X-Lightning-Amount`: the invoice amount in satoshis. It is not part of BUD07 and only repeats the amount
  inside the invoice, for clients that don't decode BOLT11.
- `X-Reason`: a human-readable description.

Clients retry the `PUT` or `GET` request with the payment preimage (64 hex characters) in the `X-Lightning`
request header. A preimage that is malformed, unknown, expired or for another file gets `400 Bad Request`
with an `X-Reason` header, as BUD07 requires. One payment unlocks the file for everyone.

## Supported Lightning LUDs

- [x] LUD06 - payRequest base spec
- [x] LUD16 - Paying to static internet identifiers (redirected to the user's wallet)

## Roadmap

- [ ] Redis optional
- [ ] SQLite for small servers
- [ ] Umbrel app store
- [ ] Start9 app store
- [ ] Import and export of a whole server

## License

MIT License (MIT)

```text

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

```
