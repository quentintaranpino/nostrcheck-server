# Registration

People register at `/register` and get an address like `name@example.com` (NIP-05). Nostr apps show it next to their name, and others can find them by it.

They sign in with a browser extension, or paste their public key and write the code the server sends them by DM. They can also type their private key, which signs in their browser and is never sent to the server. Once they have an account they can also sign in with a bunker (NIP-46), an app like Amber that keeps the key and signs for them. A password is optional.

A registration gives an account: a name, more space for files, and a place among the members of the relay. The address comes with it while the Nostr addresses module is on. Turn that module off and people still register, for your relay or your files, and nothing on the site speaks of an address.

A name has letters, numbers, dashes and underscores. How short and how long it can be is in Settings > Register.

## What an address says

When an app looks for `name@example.com`, the server answers with the key of that person and the relays they write to, from their own Nostr list. If you don't want to say the relays, turn it off in Settings > Addresses.

Someone without a list gets no relays. **Say ours when they have none** gives yours for them, good when your users publish there.

`_@example.com` is the domain itself, and apps show it as `example.com`. It is the key of the server, or the one you write in **Who the domain is**, for example yours.

**Reserved names** are the ones nobody can register, like `admin` or `support`. Who already has one keeps it, and you can still give them in Dashboard > Users.

## Adding people yourself

In Dashboard > Users. You need their public key, a name and one of your domains. To free a name, delete its row. If the user has balance, take it out first with **Add balance** and a negative amount.

The user called `public` is the server itself. Don't delete it or change its name.

## By invitation

Turn on **By invitation only** in Settings > Register. Then nobody registers without a code.

Each user can make 3 invites from their account, or the number you write there. With `0` only administrators can. You make them in Dashboard > Invites, up to a hundred at once, and for one domain if you want.

An invite is a link that brings the code: `https://example.com/register?domain=example.com&invite=...`. It works once and never expires.

If you don't want invites, leave the setting off and nothing about them appears.

## With a price

Turn on the Payments module and write the price in Settings > Payments. Short names cost more: the shortest one costs the maximum, the longest one the minimum, and the rest in between. With a maximum of 0 it is free. How to connect the wallet is in [Payments](payments.md).

A name that isn't paid is held for a day and then deleted. Someone who registers with a code by DM gets the invoice after writing the code.

You can ask for an invite and a price at the same time.

## Closing it

Turn off Registration in Settings > Modules. The addresses you already have keep working.

To take away only the page, turn off **Show the Register page** in Settings > Pages. Apps can still register people.

## Your relay and files in their lists

After registering, people are offered to add your relay and your file hosting to their Nostr lists, so that their apps use them. They see each list and sign it themselves. Turn off either one in Settings > Register.

## Lightning redirects

A user can write their own Lightning address in their account, under Addresses. From then on, a payment or a zap to `name@example.com` goes to that wallet. The server only answers where it is: the money never goes through it, and there is nothing to set up. It is the Lightning redirects module, on by default.

## Limits

One connection can finish 2 registrations a day, and get 5 free addresses in 30 days. Change both in Settings > Security, for example if a group registers from the same office.

The server also looks for addresses made by robots. See [Moderation](moderation.md#checking-people).
