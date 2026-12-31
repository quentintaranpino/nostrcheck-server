# Dashboard

For administrators, at `/dashboard`. To make somebody an administrator turn on **Admin** in their row of Users. They are one in all your domains.

## Overview

What needs you goes first: files waiting, reports, errors, little disk. You can put a notice away for a day.

Under it, the events, uploads, visitors and new users of the day, week, month or year, next to the same time before.

## The sections

| Section | What it is for |
| --- | --- |
| Visits | How many people come, to which pages and from where |
| Transactions | Every invoice, when [payments](payments.md) are on |
| Logs | What went wrong. Repeated messages take one row |
| Users | Add, rename, make an administrator, give balance |
| Check people | [Addresses that may be spam or robots](moderation.md#checking-people) |
| Invites | [Codes to register](registration.md#by-invitation) |
| Domains | [Your domains](multi-tenancy.md) |
| Lightning redirects | [Where the payments to each address go](registration.md#lightning-redirects) |
| Files | Every file, with its owner |
| Check files | [The ones waiting for you](moderation.md#checking-files) |
| File types | [What can be uploaded](file-hosting.md#file-types) |
| Reports | [What people reported](moderation.md#reports) |
| Events | What the relay keeps |
| Connections | Who is connected to the relay now, by country with Cloudflare in front |
| Usage | [What the relay spends and refuses](relay.md#how-it-is-used) |
| IP addresses, Banned | [Bans](moderation.md#bans) |
| Audit log | [Who did what](moderation.md#the-audit-log) |

A section appears while its module is on.

## Working with the tables

Search and filter over the table. Mark several rows, with Shift for all between two, to do the same to all of them. The name of a user opens their public profile, and a file opens in the viewer.

## Visits

The server counts them by itself, without cookies and without keeping who. Robots and administrators don't count, so expect a smaller number than in the logs of nginx.

For each domain with a price it also says how many saw it, asked for the invoice and paid.
