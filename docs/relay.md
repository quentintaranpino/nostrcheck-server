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

In LMDB, a database that lives inside the server, in `data/relay-lmdb/`. MariaDB gets a copy of everything, and answers when the store can't.

Keep that folder on a disk of the same machine, not on a network one. Under 2 GB of free space the relay stops taking events until there is room.

### The events you already have

After updating from 0.7, or after restoring a backup, the server copies them from MariaDB to LMDB by itself. Meanwhile the relay answers from MariaDB, and it changes to LMDB when the copy ends, without a restart. If the server stops half way, it goes on from there.

**Reads from**, in the overview of the dashboard, says how it goes. A small server takes seconds; one with seven million events took 50 minutes.

It needs free space, up to 60% of what the event tables take in MariaDB. Without it the copy waits, and the dashboard says how much is missing.

The few events it can't rebuild are listed in `logs/relay-lmdb-lost.txt`, by id.

### Looking inside

This prints events with a Nostr filter, and doesn't disturb the relay:

```bash
node scripts/relay-query.mjs '{"kinds":[1],"limit":5}'
node scripts/relay-query.mjs '{"authors":["<hex key>"]}' --count
```

### Going back to MariaDB

Set `relay.storage` to `mysql` in `config/local.json` and restart. The relay answers from memory and MariaDB, as in 0.7. If you go to LMDB again later, everything is copied again by itself.

## The relay is slow or uses too much

Look at Dashboard > Usage first: it says which app or site connects, asks and takes the most, and what is being refused. It is often one app asking for too much. Then **Subscriptions per connection** **Relay messages at once** and **per minute** are the settings that help. **Worker processes** can go up if you have cores to spare.
