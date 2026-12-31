# Updating

[Make a backup](backups.md) first, and read "Before you upgrade" of the new version in the [changelog](../CHANGELOG.md).

## With the script

```bash
sudo /opt/nostrcheck-server/scripts/update.sh --backup-db
```

Or `./scripts/update.sh --backup-db` in your own folder. It takes the new code, builds it and restarts the service. Your settings, database and files are not touched. If something fails it prints the command that brings the previous version back. The log is `/var/log/nostrcheck-update.log`.

| Option | |
| --- | --- |
| `--backup-db` | Saves the database in `backups/` first |
| `-y` | Doesn't ask |
| `--force` | Builds again even if there is nothing new |
| `--no-pull` | Builds what is in the folder |
| `--no-restart` | Leaves the restart to you |
| `-v` | Shows everything it does |

## With Docker

```bash
git pull && sudo docker compose pull && sudo docker compose up -d
```

If you changed `compose.yml`, git won't overwrite it and the pull stops. Keep your changes in a file called `compose.override.yml` instead: Docker reads both, and git ignores that one.

## By hand

```bash
git pull
npm install
npm run build
```

And restart the server.

## The first start after an update

New settings and tables are added by themselves. The server may stop once and start again while it does it: systemd and Docker bring it back. Without them, start it again yourself. The previous settings are kept in `config/local.json.bak`.

## From 0.7 to 0.8

**The events of the relay.** The relay now reads its events from LMDB, a small database inside the server that is much faster for this. The ones you already have are copied there by themselves, with the server up. You only need some free space. More in [Relay](relay.md#where-the-events-are-kept).

**Turn your plugins on again.** The ones that come with the server have new names and settings, so they are off after the update. They are in Settings > Plugins. The ones you wrote keep working, see [Plugins](plugins.md#plugins-written-before-080).

**Check the links to your server.** `/converter` is still there, and the rest of the tools are at `/tools`. If you wrote rules for your proxy by hand, compare them with [Reverse proxy](reverse-proxy.md).

**Registrations nobody paid.** The ones waiting for more than a day are deleted. Paid ones, and accounts with balance, stay.

## From before 0.7.1

The updater of those versions doesn't work. Bring the new one once, as the owner of the folder:

```bash
cd nostrcheck-server && git checkout -- package.json package-lock.json && git pull --ff-only && ./scripts/update.sh -y --force
```

With Docker there is nothing special to do. The container no longer runs as root, and `compose.yml` hands the folders over by itself.

## Going back

The updater leaves the previous commit in `refs/nostrcheck/pre-update-<date>`. Going back to 0.7 from 0.8 needs the database backup too: the tables have changed.
