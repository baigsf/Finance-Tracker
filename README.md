# Stupid Simple Subscription Tracker

A tiny self-hosted app for keeping track of monthly and yearly subscriptions — what you pay, when it renews, and which card it's on. No accounts, no bank connections, no build step.

- **Monthly + yearly** billing, normalized into a monthly and yearly total
- **Cards** (name, last 4, color) so you can see which card each sub is on
- **Logos** pulled automatically from the subscription's website (with a colored-initial fallback)
- **Renewals** list for the next 60 days, with dates that roll forward automatically
- **Pause / resume** a subscription without deleting it
- **Per-card spend** breakdown
- **Import / export** JSON backups
- Single currency setting (no FX conversion)
- One `data.json` file on disk. That's the whole database.

## Run with Docker

```sh
docker compose up -d --build
```

Open http://localhost:8090 (the container itself still listens on 8080 internally).

The host port is configurable — either edit the left side of the `ports:` mapping, or drop a `.env` next to `docker-compose.yml`:

```sh
SUBS_PORT=8095
```

Data lives in the `subs-data` Docker volume. To back up, use the app's **Settings → Export JSON**, or copy the volume.

### Behind Nginx Proxy Manager

Port 80/443 stay with NPM. Add a Proxy Host:

- **Forward Hostname / IP:** the Docker host's LAN IP (e.g. `192.168.68.72`)
- **Forward Port:** `8090` (or whatever `SUBS_PORT` is)
- **Scheme:** `http`
- Then attach your domain and SSL cert as usual.

### Plain `docker run`

```sh
docker build -t subs .
docker run -d -p 8090:8080 -v subs-data:/data --name subs subs
```

### Optional login

The app has no auth by default — keep it on your LAN/VPN, or put it behind your own reverse proxy. If you want built-in HTTP basic auth, set both variables:

```yaml
environment:
  BASIC_AUTH_USER: me
  BASIC_AUTH_PASS: change-me
```

## Run locally (no Docker)

```sh
node server.js
```

Open http://localhost:8090. Requires Node 20+. There are zero npm dependencies.

Environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8090` | Port to listen on |
| `HOST` | `0.0.0.0` | Bind address |
| `DATA_DIR` | `./data` | Where `data.json` and cached logos live |
| `BASIC_AUTH_USER` | *(empty)* | Enables basic auth when set |
| `BASIC_AUTH_PASS` | *(empty)* | Password for basic auth |

## Using it

1. Open **Cards** and add the cards you pay with (a name and last 4 is enough).
2. Hit **Add subscription**. Pick a preset (YouTube, Proton, T3 Chat, Obsidian, NextDNS, iCloud+, Cloudflare, …) or type your own.
3. Enter the price, pick monthly or yearly, set the next renewal date, and choose the card.
4. Totals, per-card spend, and upcoming renewals update as you go.

The **Website** field is only used to fetch a logo. You can paste a custom logo URL instead if the automatic one isn't right.

Keyboard: `/` focuses search, `n` opens the add dialog.

## How totals work

- Monthly subs count their full price each month.
- Yearly subs are divided by 12 for the monthly total.
- Paused subs are excluded from totals and renewals.
- If a renewal date is in the past, the next occurrence is calculated from the billing cycle — so an old monthly date keeps showing the next real charge.

## Backup / restore

- **Settings → Export JSON** downloads everything.
- **Settings → Import JSON** replaces the current data with the file's contents.
- Or just back up `data.json` (and the `logos/` cache folder next to it) from `DATA_DIR`.

## Files

```
server.js            zero-dependency Node server + JSON API
public/index.html    single-page UI
public/styles.css    styles
public/app.js        UI logic
Dockerfile
docker-compose.yml
```
