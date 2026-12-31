# Backups

## What to copy

| What | Where | |
| --- | --- | --- |
| The database | MariaDB | Users, files list, payments, bans, settings of each domain |
| Events of the relay | `data/relay-lmdb/` | With its own command, see below |
| Settings | `config/local.json` | It has the server's Nostr keys, so keep it private |
| Files | `files/` | Or your S3 bucket |
| Your plugins | `plugins/` | |
| Your texts | `resources/` | If you edited the terms, privacy or legal pages |
| Your logos | `src/pages/static/resources/tenants/` | If you changed them in Settings > Appearance |

Redis is a cache, there is nothing to save there.

**The events of the relay are not in the database** of a server installed with 0.8.0 or later, nor of one where you pressed **Use only LMDB** in the dashboard. Without a copy of `data/relay-lmdb/` they are lost. If `relay.storage` is `lmdb-only` in `config/local.json`, you are one of them. When it isn't there, the database still has them too and that copy can be left out.

Don't copy that folder with `cp` or `tar` while the server runs, it can come out broken. There is a command for it.

## Making one

The database first and the files after, so that no file in the list is missing. With the script install, from the server folder:

```bash
sudo mariadb-dump --single-transaction --quick nostrcheck | gzip > nostrcheck-db.sql.gz
sudo tar czf nostrcheck-files.tar.gz config/local.json files plugins resources src/pages/static/resources/tenants
sudo -u "$(stat -c %U data)" node scripts/relay-lmdb-copy.mjs backups/relay-lmdb-$(date +%F)
```

The last line is for the relay. It makes a good copy with the server running, opens it to be sure, and leaves it in `backups/`.

If `tar` says that `tenants` doesn't exist, you never uploaded a logo: take it out of the command.

With Docker, from the folder of `compose.yml`:

```bash
sudo docker compose exec -T mariadb mariadb-dump -unostrcheck -pnostrcheck --single-transaction --quick nostrcheck | gzip > nostrcheck-db.sql.gz
sudo tar czf nostrcheck-files.tar.gz config files plugins resources data/logos
sudo docker compose exec app node scripts/relay-lmdb-copy.mjs logs/relay-lmdb-copy
sudo mv logs/relay-lmdb-copy relay-lmdb-copy
```

If your `compose.yml` is older than 0.8.0 it has no `data/logos` and the logos live inside the container, where the next update loses them. Take them out before you update, with `sudo docker compose cp app:/usr/src/app/src/pages/static/resources/tenants ./data/logos`.

Keep the copies on another machine. A backup next to the server goes with it.

## Bringing it back

1. Install the same version on the new machine, and stop the server.
2. Put back `config/local.json`, `files/`, `plugins/`, `resources/` and the logos. If the database of the new machine has another user or password, write them in `config/local.json`.
3. Load the database:

   ```bash
   gunzip < nostrcheck-db.sql.gz | sudo mariadb nostrcheck      # script
   gunzip < nostrcheck-db.sql.gz | sudo docker compose exec -T mariadb mariadb -unostrcheck -pnostrcheck nostrcheck      # Docker
   ```

4. Give the files to the user the server runs as: `sudo chown -R nostrcheck: /opt/nostrcheck-server`, or uid 1000 with Docker.
5. Put the copy of the relay in `data/relay-lmdb/`, with nothing else in it. If you don't have one because the events are in the database, leave that folder empty.
6. Start the server. With the folder empty it [brings the events](relay.md#the-events-you-already-have) from the database by itself.
7. Empty the cache of Redis if the machine is not new: `redis-cli flushall`. It empties all of Redis, so not if another program uses it.

Try it once before you need it.
