---
name: Bug report
about: Something doesn't work as it should
title: ''
labels: ''
assignees: ''

---

**What happens**
What you see, and what you expected to see.

**How to make it happen**
1. Go to '...'
2. Press '...'

**Your server**
 - Version (bottom of the dashboard, or `package.json`):
 - Installed with: [install script, Docker, by hand]
 - Behind: [nginx, Cloudflare, Traefik, Caddy, nothing]
 - System: [e.g. Debian 13]

**Log**
The lines around the error. `sudo journalctl -u nostrcheck -n 100`, or `sudo docker compose logs --tail 100 app`. Take out keys, passwords and addresses you don't want to be public.

**Browser or Nostr app, if it is about one**
Name and version.

**Screenshots**
If they help.

If it is a security problem, don't write it here: tell the maintainer in private first.
