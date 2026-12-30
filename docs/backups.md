# Backups

## What to copy

| What | Where | |
| --- | --- | --- |
| The database | MariaDB | Users, files list, payments, bans, settings of each domain, events of the relay |
| Settings | `config/local.json` | It has the server's Nostr keys, so keep it private |
| Files | `files/` | Or your S3 bucket |
| Your plugins | `plugins/` | |
| Your texts | `resources/` | If you edited the terms, privacy or legal pages |
| Your logos | `src/pages/static/resources/tenants/` | If you changed them in Settings > Appearance |

You can leave out `data/relay-lmdb/`. The database has the same events and the store can be made again from it. Copying that folder with the server running gives you a broken copy. Redis is a cache, there is nothing to save there.

## Making one

The database first and the files after, so that no file in the list is missing. With the script install, from the server folder:

```bash
sudo mariadb-dump --single-transaction --quick nostrcheck | gzip > nostrcheck-db.sql.gz
sudo tar czf nostrcheck-files.tar.gz config/local.json files plugins resources src/pages/static/resources/tenants
```

If `tar` says that `tenants` doesn't exist, you never uploaded a logo: take it out of the command.

With Docker, from the folder of `compose.yml`:

```bash
sudo docker compose exec -T mariadb mariadb-dump -unostrcheck -pnostrcheck --single-transaction --quick nostrcheck | gzip > nostrcheck-db.sql.gz
sudo tar czf nostrcheck-files.tar.gz config files plugins resources data/logos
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
5. Empty `data/relay-lmdb/` if there is something in it. It has to match the database.
6. Start the server, and [import the events](relay.md#where-the-events-are-kept) of the relay again.
7. Empty the cache of Redis if the machine is not new: `redis-cli flushall`. It empties all of Redis, so not if another program uses it.

Try it once before you need it.
