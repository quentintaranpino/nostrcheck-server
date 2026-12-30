# Reverse proxy

The server speaks plain HTTP on port 3000 and only on the machine it runs on. A proxy in front of it gives it HTTPS and its public names. The install script sets up nginx for you, so this page is for Docker, for installs by hand and for Cloudflare.

## What the proxy has to do

- Serve three names with HTTPS: `example.com`, `cdn.example.com` and `relay.example.com`.
- Send `cdn.example.com/...` to `/api/v2/media/...`, and `relay.example.com/` to `/api/v2/relay/`.
- Let WebSockets through. The relay needs them.
- Pass the `Host` header as it came, and `X-Forwarded-Proto`. Without the second one the server thinks there is no HTTPS, and in production you can't sign in.
- Write `X-Real-IP` and `X-Forwarded-For` itself, and drop any `CF-Connecting-IP` that a visitor sends. The server believes these headers when they come from a proxy, and bans and limits work on that address.
- Accept bodies as large as your largest file.

The main domain needs no rewriting: `/upload`, `/<hash>`, `/relay` and `/.well-known/...` are answered as they are. Rules from older versions that rewrote them can go.

## Docker

Install nginx and certbot on the host. Save this as `/etc/nginx/sites-available/example.com.conf`, with your domain:

```nginx
map $http_upgrade $nostrcheck_connection {
    default upgrade;
    ''      close;
}

server {
    listen 80;
    listen [::]:80;
    server_name example.com;
    client_max_body_size 100M;

    location / {
        proxy_pass http://127.0.0.1:3000;
        include /etc/nginx/snippets/nostrcheck-proxy.conf;
    }
}

server {
    listen 80;
    listen [::]:80;
    server_name cdn.example.com;
    client_max_body_size 100M;

    location /static {
        proxy_pass http://127.0.0.1:3000/static;
        include /etc/nginx/snippets/nostrcheck-proxy.conf;
    }

    location / {
        proxy_pass http://127.0.0.1:3000/api/v2/media/;
        include /etc/nginx/snippets/nostrcheck-proxy.conf;
    }
}

server {
    listen 80;
    listen [::]:80;
    server_name relay.example.com;

    location /static {
        proxy_pass http://127.0.0.1:3000/static;
        include /etc/nginx/snippets/nostrcheck-proxy.conf;
    }

    location / {
        proxy_pass http://127.0.0.1:3000/api/v2/relay/;
        proxy_buffering off;
        include /etc/nginx/snippets/nostrcheck-proxy.conf;
    }
}
```

And this as `/etc/nginx/snippets/nostrcheck-proxy.conf`:

```nginx
proxy_http_version 1.1;
proxy_set_header Host $host;
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-For $remote_addr;
proxy_set_header CF-Connecting-IP "";
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header Upgrade $http_upgrade;
proxy_set_header Connection $nostrcheck_connection;
proxy_read_timeout 300s;
proxy_send_timeout 300s;
```

Then turn it on and ask for the certificates:

```bash
sudo ln -s /etc/nginx/sites-available/example.com.conf /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d example.com -d cdn.example.com -d relay.example.com
```

Certbot adds HTTPS to the same file. Now set **Hostname** in Settings > Server, and change to Production as [Getting started](getting-started.md#first-steps) says.

If your proxy runs in another container, put it in the same Docker network and send it to `app:3000`. If it runs on another machine, `compose.yml` says how to open the port; make sure only the proxy can reach it.

## Other proxies

Caddy, Traefik and the rest work if they do what the list at the top says. The two rewrites, of `cdn.` and `relay.`, are what people forget.

## Cloudflare

Turn on the orange cloud for the three names. In Cloudflare set SSL/TLS to Full (strict) and leave WebSockets on, under Network.

The server then sees Cloudflare's address instead of the visitor's, unless nginx takes the real one from Cloudflare. The script does it, on a new install or on one you have:

```bash
bash install.sh --cloudflare --rewrite-nginx
```

It trusts `CF-Connecting-IP` only when the connection comes from Cloudflare. By hand, add a `set_real_ip_from` line for each of [their ranges](https://www.cloudflare.com/ips/) and `real_ip_header CF-Connecting-IP;` to the three servers.

Cloudflare limits the size of one upload: 100 MB in the free plan. Larger files have to go through a name with the grey cloud.

There are two things the server can do with Cloudflare, both in Settings > Security and with an API token:

- **Clear its cache** when a file is deleted or banned. The token needs Zone Read and Cache Purge. Without it, a deleted file can stay in Cloudflare as long as **CDN cache time** says, an hour by default.
- **Block banned addresses there**, before they reach you. The token also needs Account Filter Lists Edit and Zone WAF Edit. The server makes the list and its rule.

The map of relay connections by country also needs Cloudflare in front.

## If something doesn't work

- *You sign in and you are out again*: production without HTTPS, or a proxy that doesn't send `X-Forwarded-Proto`.
- *413 when uploading*: `client_max_body_size` is smaller than the file. Raise it together with **Largest file** in Settings > Files.
- *The relay doesn't connect*: open `https://relay.example.com` with `curl -H 'Accept: application/nostr+json'`. If JSON comes back, the proxy is not passing WebSockets.
- *Everybody has the same IP address in the dashboard*: the proxy is not sending `X-Real-IP`, or you are behind Cloudflare without `--cloudflare`.
