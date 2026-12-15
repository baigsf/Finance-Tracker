<p align="center">
  <img src="public/wallet.svg" alt="Finance Tracker logo" width="72" height="72">
</p>

<h1 align="center">Finance Tracker</h1>

<p align="center">
  A super simple, self-hosted way to track bills and keep quick links to your financial services.<br>
  No bank connections or tie-ins, just a simple bill monitor.
</p>

<p align="center">
  <img src="docs/finance-tracker-dashboard.png" alt="Finance Tracker dashboard screenshot" width="100%">
</p>

---

## Features

- **Monthly & yearly billing** — automatically normalized into monthly and yearly totals
- **Finance services quick links** — save one-click shortcuts to your banks, cards, and financial portals
- **Cards** — tag subscriptions with the card they're charged to (name, last 4, color) and view per-card monthly spend; cards are just labels, never linked to a bank
- **Upcoming renewals** — see what's due in the next 60 days, with renewal dates that roll forward automatically
- **Pause & resume** — temporarily exclude a subscription from totals and renewals without deleting it
- **Search, filter & sort** — filter by card and sort by next renewal, price, name, or recently added
- **Built-in sign-in** — simple local account login (plus optional HTTP basic auth)
- **Backup & restore** — export and import your entire setup as JSON
- **Zero dependencies** — single currency setting, no build step, and plain JSON files on disk (`data.json` & `auth.json`)

## Run with Docker

```sh
docker compose up -d --build
```

Open `http://localhost:8090` (the container listens on `8080` internally).

To change the host port, edit the left side of the `ports:` mapping or add a `.env` file next to `docker-compose.yml`:

```sh
FINANCE_TRACKER_PORT=8095
```

Data is stored in the `finance-tracker-data` Docker volume. Back it up anytime via **Settings → Export JSON** or by copying the volume.

### Behind Nginx Proxy Manager

Keep ports `80`/`443` on NPM and add a Proxy Host:

- **Forward Hostname / IP:** your Docker host's LAN IP (e.g. `192.168.1.50`)
- **Forward Port:** `8090` (or your configured `FINANCE_TRACKER_PORT`)
- **Scheme:** `http`

Attach your domain and SSL certificate as usual.

### Plain `docker run`

```sh
docker build -t finance-tracker .
docker run -d -p 8090:8080 -v finance-tracker-data:/data --name finance-tracker finance-tracker
```

### Optional HTTP basic auth

Finance Tracker includes built-in local sign-in. If you also want HTTP basic auth in front of the app, set both environment variables:

```yaml
environment:
  BASIC_AUTH_USER: me
  BASIC_AUTH_PASS: change-me
```

## Run locally (no Docker)

Requires **Node 20+** and has zero npm dependencies:

```sh
node server.js
```

Open `http://localhost:8090`.

### Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8090` | Port to listen on |
| `HOST` | `0.0.0.0` | Bind address |
| `DATA_DIR` | `./data` | Directory where `data.json` and `auth.json` are stored |
| `BASIC_AUTH_USER` | *(empty)* | Enables HTTP basic auth when set with `BASIC_AUTH_PASS` |
| `BASIC_AUTH_PASS` | *(empty)* | Password for HTTP basic auth |

## Using it

1. Create an account (or sign in) on first launch.
2. Open **Cards** to add the cards you pay with (name, last 4 digits, and color).
3. Click **+ Add bills** to enter the name, price, billing cycle, next renewal date, card, category, and optional notes.
4. Use the **Finance services** panel to add quick links to your banks, credit card portals, or other financial sites.
5. Totals, upcoming renewals, and per-card monthly spend update automatically.

**Keyboard shortcuts:** `/` focuses search, `n` opens the add subscription dialog.

## How totals work

- Monthly subscriptions count their full price each month.
- Yearly subscriptions are divided by 12 for the monthly total.
- Paused subscriptions are excluded from totals and upcoming renewals.
- Past renewal dates automatically roll forward based on the billing cycle so the next real charge is always shown.

## Backup & restore

- **Settings → Export JSON** downloads a full backup of your subscriptions, cards, quick links, and settings.
- **Settings → Import JSON** replaces the current data with the uploaded backup file.
- You can also back up `data.json` directly from `DATA_DIR`.

## Project files

```text
server.js                     zero-dependency Node server + JSON API
public/index.html             single-page UI
public/styles.css             styles
public/app.js                 client-side logic
public/wallet.svg             app logo & SVG favicon
public/apple-touch-icon.png   180×180 Apple touch icon (generated from wallet.svg)
Dockerfile
docker-compose.yml
```
