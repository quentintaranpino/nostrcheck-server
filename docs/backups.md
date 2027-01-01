# Backups

A copy has the events of the relay, the database, your settings with the logos, texts and plugins, and the uploaded files if you want them. It is made without stopping the server, and it is read to the end before it counts as good.

## Automatic copies

In **Settings > Backups** turn on **Automatic backups**, and choose how often and at what time. They are off at first, because only you know how much room there is.

**Dashboard > Backups** lists them, says how each one went and makes one when you press **Back up now**. If the last one failed, or too many days go by without one, the overview says so.

| Part | What | File |
| --- | --- | --- |
| Events of the relay | `data/relay-lmdb/` | `relay.mdb.gz` |
| Database | Users, files list, payments, bans, settings of each domain | `database.sql.gz` |
| Settings, logos, texts and plugins | `config/`, `resources/`, `plugins/` and the logos | `settings.tar.gz` |
| Uploaded files | `files/`. Off at first, it is the biggest part. Files in an S3 bucket don't go in | The `files` folder, next to the copies |

Redis is a cache, there is nothing to save there.

The uploaded files are one folder for all the copies, and each copy only adds the new ones. **A banned file never goes in**, nor the same file uploaded by somebody else, nor anything of a banned person. If the ban comes later, it is deleted from the copies in a minute. Hidden and deleted files go with the next copy. If you keep more copies on another machine, delete there too what is not in this folder any more.

Each copy is a folder with its date. The old ones go only after a new one is good, and you choose how many of the latest, weekly and monthly ones stay.

**Keep them on another disk or another machine.** A copy next to the server goes with it. The folder can be a mounted NAS or a second disk, and the user of the server has to be able to write in it.

The settings have the private keys of your server, so a copy is a secret too. With **Lock them with a password** nobody can open the copies without it. Keep it somewhere else than this server, because without it you can't open them either.

## With a command

The same copy, for your own cron or to collect it from another machine. It works with the automatic ones off, and shows in the same list.

```bash
sudo -u "$(stat -c %U data)" node scripts/backup.mjs      # script, from the folder of the server
sudo docker compose exec app node scripts/backup.mjs      # Docker, from the folder of compose.yml
```

`--folder` leaves it somewhere else, `--keep 3` says how many stay there, `--parts relay,database` takes only those, and `--reviewed` leaves out the files nobody has reviewed. The last line it writes is the folder of the copy, and it ends with an error when it isn't good.

With Docker and a `compose.yml` older than 0.8.0, take the new one or add `./backups:/usr/src/app/backups` to its volumes. Without it the copies stay inside the container and go with the next update. The same happens with the logos, take them out before you update with `sudo docker compose cp app:/usr/src/app/src/pages/static/resources/tenants ./data/logos`.

## Bringing it back

1. Install the same version on the new machine, and copy the folder of the copy to its `backups/`, and `files` next to it if you have it.
2. Stop the server.
3. See that the copy is good. This changes nothing:

   ```bash
   sudo node scripts/restore.mjs backups/2027-01-01_0400 --check
   ```

4. Bring it back. It says what it will replace and waits for your yes:

   ```bash
   sudo node scripts/restore.mjs backups/2027-01-01_0400
   ```

   `--parts relay` brings only that. The database and Redis of the new machine keep their own user and password. What was there is moved aside, except the tables of the database, which are replaced.

5. Give the files to the user of the server: `sudo chown -R nostrcheck: /opt/nostrcheck-server`.
6. Empty the cache of Redis if the machine is not new: `redis-cli flushall`. It empties all of Redis, so not if another program uses it.
7. Start the server.

With Docker, steps 2 to 7 are:

```bash
sudo docker compose stop app
sudo docker compose run --rm app node scripts/restore.mjs backups/2027-01-01_0400
sudo docker compose exec redis redis-cli flushall
sudo docker compose start app
```

Try it once before you need it.
