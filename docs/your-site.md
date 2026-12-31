# Your site

What people see when they open `example.com`, and how to make it yours. Everything here can be different in each of your [domains](multi-tenancy.md).

## How it looks

In Settings > Appearance. The theme sets everything at once, and from there you change the colors, the background, the fonts and the corners. A preview shows it in light and in dark before you save.

Your logo goes in two versions, one for light and one for dark. The site icon is for the browser tab. An SVG looks sharp at any size.

## The home page

**What it shows** is the picture next to the title: the drawing of the network, an image of yours, or nothing.

Under it go the blocks you choose, in the order you want: the addresses to connect to, the relay today, recent files, most seen files, recent notes, new people, and one with your own text and pictures. That one comes with a short text about what Nostr is, until you write yours.

A block only appears while its module is on.

## Gallery, relay and directory

Each one can be a list or a grid, and you decide what goes first. You can also leave the order to the visitor. It is all in Settings > Appearance.

Files and notes that are hidden, banned or marked as NSFW stay out of these pages.

## Tools and the converter

`/tools` has a box for keys, events, filters, links and relays. `/converter` is the same box only for keys, for whoever searches how to turn an npub into hex. Keys are converted in the browser and are never sent.

## Turning pages off

Register, Gallery, Upload, Directory, Relay, Docs, Tools and the converter can go in Settings > Pages. The page and its links leave the site, and what it was for goes on working from apps. To stop the service too, turn off its module in Settings > Modules.

Administrators always see the documentation, because the settings link to it.

## Search engines

There is nothing to set up. The server makes `/robots.txt` and `/sitemap.xml` for each domain. The sitemap has the pages that are on and the profiles with something to see, the last active first. A profile without notes, files or a description is left out until it has something.

In Settings > Pages each page has its title, its description and **Hide from search engines**.

To see how you are doing, add your domain in Google Search Console and give it `https://example.com/sitemap.xml`.

## The legal pages

`/tos`, `/privacy` and `/legal` come with texts to start from, in `resources/`. Read them, they are yours. Who runs the server goes in Settings > Legal.

## A status page

If you have one, write its address in Settings > Server. It appears at the foot of every page and on the relay page. Better on another machine, or it goes down with the server.
