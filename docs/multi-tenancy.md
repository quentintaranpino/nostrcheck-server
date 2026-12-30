# Several domains

One server can answer for many domains, each with its own name, look, prices and modules. They share the machine, the database and the wallet.

## Adding a domain

1. Point `other.com`, `cdn.other.com` and `relay.other.com` to the machine.
2. In Settings > Server turn on **Settings per domain**. You only do this once.
3. In Dashboard > Domains add it, in lowercase.
4. Give it a place in nginx: copy the site file of your first domain, change the names, and ask for its certificates with certbot. [Reverse proxy](reverse-proxy.md) has the file.
5. In Settings choose the domain in the list at the top and write its **Hostname**. Then its name, its logo and whatever else you want to be different.

People can register an address on it from that moment.

## How the settings work

Settings has a list of domains at the top. With none chosen you change the settings of the whole server. With one chosen, only that domain's.

A domain uses the general value until it has one of its own. Fields that have it say so, and let you go back to the general one. If you change the general value later, the domains with their own keep theirs.

Some settings are only general, and don't appear when a domain is chosen: the database, where files are kept, storage limits, the wallet, the legal details, the environment, the limits per visitor, notifications and the logs.

## Modules

Files, Nostr addresses, Registration, Relay, Lightning redirects, Payments, Plugins and the Website can be on in one domain and off in another. The rest is always on, for all.

## What is shared

Know this before you give a domain to somebody else:

- An administrator is an administrator of every domain.
- A ban applies everywhere.
- A file belongs to a key, not to a domain. The storage limit and the balance of a person are the same in all of them.
- The money of every domain arrives at the same wallet.
- The relay has the same events in all of them, unless you turn on **Isolated** in Settings > Relay: then each one only shows its own.

If you need two sites with nothing in common, with different people in charge, run two servers.

## Removing one

Turn it off in Dashboard > Domains. Its addresses stop working and its data stays, in case you change your mind.
