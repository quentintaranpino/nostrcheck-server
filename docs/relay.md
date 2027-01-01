# Relay

The relay is off in a new server. Turn it on in Settings > Modules.

Its address is `wss://relay.example.com`. `wss://example.com/relay` and `wss://example.com` work too, if you didn't set up the subdomain. In that case write the one you want people to see in Settings > Relay, **Address**.

To check that it answers:

```bash
curl -H 'Accept: application/nostr+json' https://relay.example.com
```

It has search (NIP-50), counts (NIP-45) and negentropy to sync with others (NIP-77). The full list of what it supports is in that answer.

## Who can use it

Open to everybody at first. Two switches in Settings > Relay change it:

- **Only events by members**: everyone reads, only members write.
- **Members only**: they have to log in to read as well (NIP-42).

A member is anyone with an address on your server. To let in somebody without one, or to give out invite codes for the relay, use an app that speaks NIP-86, the relay management API, signed in with an administrator's key. It can also ban keys, events and addresses. The methods are in [the API](api.md#relay-management).

These invite codes are for the relay. The ones to register an address are [another thing](registration.md#by-invitation).

Direct messages and other private events are only given to the people in them, and that needs their app to log in.

## Rules of your own

The limits of size, number of tags, proof of work and age are in Settings > Relay. For words, kinds or people, use the [plugins](plugins.md): **Note filter** and **Web of trust** do the usual things.

Notes with some hashtags, or marked as sensitive, stay out of your web pages but the relay keeps serving them. The list is in the same page.

## Where the events are kept

In LMDB, a database that lives inside the server, in `data/relay-lmdb/`. Users, files and payments stay in MariaDB.

A server installed with 0.8.0 or later keeps them only there. One that comes from 0.7 writes each event in MariaDB too, until you decide otherwise. In both cases put that folder in your [backups](backups.md).

Keep that folder on a disk of the same machine, not on a network one. Under 2 GB of free space the relay stops taking events until there is room.

### How long they are kept

Always, private messages (kinds 4, 1059 and 14) included. An event goes when it expires (NIP-40), when its author deletes it, when somebody asks to vanish, or when you ban it. Who receives a private message can delete it too. Ephemeral events are never kept.

### The events you already have

After updating from 0.7, or after restoring a backup, the server copies them from MariaDB to LMDB by itself. Meanwhile the relay answers from MariaDB, and it changes to LMDB when the copy ends, without a restart. If the server stops half way, it goes on from there.

**Reads from**, in the overview of the dashboard, says how it goes. A small server takes seconds; one with seven million events took 50 minutes.

It needs free space, up to 60% of what the event tables take in MariaDB. Without it the copy waits, and the dashboard says how much is missing.

The few events it can't rebuild are listed in `logs/relay-lmdb-lost.txt`, by id.

### Leaving MariaDB behind

When every event is in LMDB, the overview of the dashboard offers two more steps. They are up to you, and there is no hurry.

1. **Use only LMDB** stops writing the copy in MariaDB. The relay needs less memory and starts in seconds. There is no way back without losing the events that arrive later.
2. **Delete the old copy** removes the events left in MariaDB and gives the disk back. It can't be undone.

Make a copy of the store before each one.

### Looking inside

This prints events with a Nostr filter, and doesn't disturb the relay:

```bash
node scripts/relay-query.mjs '{"kinds":[1],"limit":5}'
node scripts/relay-query.mjs '{"authors":["<hex key>"]}' --count
```

### Going back to MariaDB

Only while MariaDB still gets its copy. Set `relay.storage` to `mysql` in `config/local.json` and restart. The relay answers from memory and MariaDB, as in 0.7. If you go to LMDB again later, everything is copied again by itself.

## How it is used

Dashboard > Usage says which apps and sites connect, how much they ask and take, which kinds of event take the data, and what is refused and why, with the setting behind each limit. It keeps numbers for each day, never who.

Some refusals are good: they are programs that copy everything, or that send far too much at once. If an app that your people use is there every day, raise the limit it runs into.

## The relay is slow or uses too much

Look at Dashboard > Usage first. It is often one app asking for too much. Then **Subscriptions per connection**, **Relay messages at once** and **per minute** are the settings that help. **Worker processes** can go up if you have cores to spare.
