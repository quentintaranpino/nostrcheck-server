# File hosting

The server speaks [Blossom](https://github.com/hzrd149/blossom): apps upload a file and it gets a link with its hash, so the same file has the same name in any Blossom server. NIP-96 still works for older apps.

In a Nostr app, write `https://example.com` where it asks for a Blossom or media server. On the web, sign in and use the upload button.

## What is changed and what isn't

A file sent to `/upload` is stored as it comes, byte by byte. Most apps use this one.

A file sent to `/media` is made smaller for the web: images become WebP, videos MP4, and the position where they were taken is removed. The sizes are in Settings > Files. On the web page of the server you choose for each file.

Adding `?w=200`, `?w=400` or `?w=800` to the link of an image gives a thumbnail.

## File types

Images, MP4, MOV, MPEG and WebM video, and MP3 are accepted from the start. To accept something else, like PDF or `application/octet-stream`, go to Dashboard > File types, add it or turn it on. Whatever is not in that list gets a 415 answer.

If you want different types for people without an address, the plugin **Upload rules** does it.

## Who can upload

Anyone with a Nostr key. Turn off **Anyone can upload** in Settings > Files and it is only for people with an address here.

The largest file is 100 MB. When you raise it, raise `client_max_body_size` in nginx as well.

## Storage limit

Off by default. Turn on **Limit storage per user** in Settings > Files, and choose how many GB are free with an address and without one.

It counts per key, in all your domains together. Whoever goes over keeps their files and can't upload more until they delete some. The server's own key has no limit.

People with an address can buy more, by months of 30 days, if the [Payments](payments.md) module is on. They pay with an invoice or from their balance. It isn't renewed by itself, and when it ends nothing is deleted.

## On S3

In Settings > Storage choose **S3 bucket** and fill in the endpoint, the bucket and the keys. Any service that speaks S3 works; for Cloudflare R2 the region is `auto`. Restart the server after saving.

Changing from one to the other doesn't move the files you already have. Copy them first with a tool like `rclone`, keeping the folders as they are.

## The cdn name

`cdn.example.com` answers the same files. Turn on **Serve from the cdn subdomain** if you want the links to use it, for example to put a CDN only in front of the files. A CDN can keep a file for an hour after you delete it; to clear it at once with Cloudflare see [Reverse proxy](reverse-proxy.md#cloudflare).

## What each user has

In `/account`: their files with search, private tags and bulk actions, statistics, storage, and a way to bring files from other Blossom servers. A hidden file stays out of the gallery and the lists, but whoever has the link can still open it.
