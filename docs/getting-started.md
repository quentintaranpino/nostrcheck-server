# Getting started

## What you need

A machine with Debian 12 or 13, or Ubuntu 22.04 or 24.04, on x86_64 or arm64. With Docker, any system that runs it.

A domain, and three DNS names pointing to the machine: `example.com`, `cdn.example.com` for the files and `relay.example.com` for the relay. Create them before installing, the certificates need them.

The install script brings everything else: Node.js 24, MariaDB, Redis, nginx and FFmpeg. By hand you need Node.js 20 or newer (an even version), npm 10.4 or newer, MariaDB and Redis. Oracle's MySQL is not supported.

## Install with the script

```bash
curl -fsSLO https://raw.githubusercontent.com/quentintaranpino/nostrcheck-server/main/scripts/install.sh && bash install.sh
```

It asks for your domain and your public key, and does the rest. With your key you are the administrator from the start and the door is closed. It can also go in the command, with `--admin npub1...`. At the end it prints where everything is. If you are behind Cloudflare add `--cloudflare`, and see [Reverse proxy](reverse-proxy.md#cloudflare). `bash install.sh --help` lists the other options.

## Install with Docker

```bash
git clone https://github.com/quentintaranpino/nostrcheck-server.git && cd nostrcheck-server && sudo docker compose up -d
```

The site is now on port 3000 of the same machine, and nowhere else. Put a proxy with HTTPS in front of it: [Reverse proxy](reverse-proxy.md#docker) has a complete example.

To look at it from your own computer before that, open a tunnel and go to `http://localhost:3000`:

```bash
ssh -L 3000:127.0.0.1:3000 you@example.com
```

## First steps

Do these before you tell anyone the address. Without your key in the install, **Auto-login** is on, so everyone who opens the site is an administrator. If you gave it, skip 4 and 5.

1. **HTTPS.** The script asks for certificates. If you said no, run it now:

   ```bash
   sudo certbot --nginx -d example.com -d cdn.example.com -d relay.example.com
   ```

2. **Keep the keys.** On its first start the server makes a Nostr key pair of its own. It signs with it and sends messages from it. Copy `config/local.json` to a safe place: both keys are there.

3. **Set the domain.** With Docker, go to Settings > Server and write yours in **Hostname**. The script has already done it.

4. **Add yourself.** In Dashboard > Users add a user with your public key and the name you want, and turn **Admin** on for that row. There is a user called `public` already: it is the server itself, and it answers for `_@example.com`. Don't delete it.

5. **Close the door.** In Settings > Server turn off **Auto-login**. Then sign in with your key, with a browser extension or with the code the server sends you by DM.

6. **Production.** In the same page change **Environment** to Production, and restart:

   ```bash
   sudo systemctl restart nostrcheck      # script
   sudo docker compose restart app        # Docker
   ```

   In development mode the server skips some checks of who is signing. Production needs HTTPS: without it the session cookie is not kept and nobody can sign in.

7. **Turn on what you want.** The relay, payments and plugins are off. They are in Settings > Modules.

## If you lock yourself out

Open `config/local.json`, set `"autoLogin": true`, or `"environment": "development"` if the problem is HTTPS, and restart the server. Fix it from the dashboard and set it back. While auto-login is on anyone can get in, so be quick, or stop nginx and use the tunnel from above.

The first start also sends a password for the user `public`, as a Nostr DM to the server's own key. To read it you need a Nostr app signed in with that key. Most people never need it.

## Where things are

The script installs in `/opt/nostrcheck-server` when you run it as root, and in `./nostrcheck-server` when you don't.

| What | Where |
| --- | --- |
| Settings you changed | `config/local.json` |
| Uploaded files | `files/` |
| Events of the relay | `data/relay-lmdb/`, and the database |
| Logs of the server | `logs/`, and `sudo journalctl -u nostrcheck -f` |
| Your plugins | `plugins/` |
| Terms, privacy and legal texts | `resources/`, edit them, they are only a start |
| Log of the install | `/var/log/nostrcheck-install.log` |

With Docker the same folders are next to `compose.yml`, the database is in `data/mysql/`, and the log is `sudo docker compose logs -f app`.
