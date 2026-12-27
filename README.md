<p align="center">
  <img src="public/wallet.svg" alt="Finance Tracker logo" width="72" height="72">
</p>

<h1 align="center">Finance Tracker</h1>

<p align="center">
  A super simple, blazing-fast, self-hosted way to track bills, student loans, and quick links to your financial services.<br>
  No bank connections or tie-ins, just a clean personal finance monitor.
</p>

<p align="center">
  <img src="docs/finance-tracker-app.png" alt="Finance Tracker dashboard screenshot" width="100%">
</p>

---

## Features

- **Monthly & yearly billing** — automatically normalized into monthly and yearly totals
- **Student loan tracker** — dedicated `/student-loans` page to track subsidized and unsubsidized loans, balances, APR interest rates, service providers (Nelnet, MOHELA, Aidvantage, EdFinancial, etc.), loan status, estimated monthly interest, and avalanche payoff order
- **Finance services quick links** — save one-click shortcuts to your banks, cards, and financial portals
- **Cards** — tag bills with the card they're charged to (name, last 4, color) and view per-card monthly spend; cards are just labels, never linked to a bank
- **Upcoming renewals** — see what's due in the next 60 days, with renewal dates that roll forward automatically
- **Pause & resume** — temporarily exclude a bill from totals and renewals without deleting it
- **Search, filter & sort** — filter by card and sort by next renewal, price, name, or recently added
- **Built-in sign-in** — simple local account login (plus optional HTTP basic auth), 100% compatible with existing `data.json` & `auth.json` files
- **Backup & restore** — export and import your entire setup as JSON
- **Zero-dependency Go binary** — single static binary with embedded & pre-compressed static assets, cached JSON responses, `FROM scratch` Docker image (~7 MB), and instant `docker compose up` / `down`

## Run with Docker

```sh
docker compose up -d --build
```

Stop and remove the container cleanly:

```sh
docker compose down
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

Requires **Go 1.24+** and has zero external dependencies:

```sh
go run .
```

Or compile a single standalone binary (with all UI assets embedded):

```sh
go build -trimpath -ldflags="-s -w" -o finance-tracker .
./finance-tracker
```

Open `http://localhost:8090`.

### Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8090` | Port to listen on |
| `HOST` | `0.0.0.0` | Bind address |
| `DATA_DIR` | `./data` | Directory where `data.json` and `auth.json` are stored |
| `PUBLIC_DIR` | *(embedded)* | Optional directory to serve static assets from disk instead of embedded assets |
| `PUBLIC_URL` | *(empty)* | Optional public URL shown in startup logs |
| `BASIC_AUTH_USER` | *(empty)* | Enables HTTP basic auth when set with `BASIC_AUTH_PASS` |
| `BASIC_AUTH_PASS` | *(empty)* | Password for HTTP basic auth |
| `LOG_LEVEL` | `info` | Logging verbosity (`debug`, `info`, `warn`, `error`) |
| `LOG_HEALTH` | `false` | Set to `true` to log successful `/api/health` checks |

## Using it

1. Create an account (or sign in) on first launch.
2. Open **Cards** to add the cards you pay with (name, last 4 digits, and color).
3. Click **+ Add bills** to enter the name, price, billing cycle, next renewal date, card, category, and optional notes.
4. Use the **Finance services** panel to add quick links to your banks, credit card portals, or other financial sites.
5. Switch to the **Student Loans** tab (`/student-loans`) to add subsidized and unsubsidized loans with their balance, interest rate (APR), service provider, status, and optional monthly payment or due date.
6. Totals, upcoming renewals, per-card spend, and student loan breakdowns update automatically.

**Keyboard shortcuts:** `/` focuses search, `n` opens the add bill / add loan dialog.

## How totals work

- Monthly bills count their full price each month.
- Yearly bills are divided by 12 for the monthly total.
- Paused bills are excluded from totals and upcoming renewals.
- Past renewal dates automatically roll forward based on the billing cycle so the next real charge is always shown.
- On the **Student Loans** page, **Weighted avg APR** is weighted by each active loan's current balance, and **Est. monthly interest** automatically excludes subsidized loans currently in school, grace period, or deferment (as well as paid-off loans).

## Backup & restore

- **Settings → Export JSON** downloads a full backup of your bills, cards, quick links, student loans, and settings.
- **Settings → Import JSON** replaces the current data with the uploaded backup file.
- You can also back up `data.json` directly from `DATA_DIR`.

## Project files

```text
main.go                       server entrypoint, built-in -healthcheck, graceful shutdown
handlers.go                   HTTP router, auth/session cookies, JSON API, structured logger
store.go                      in-memory state with cached JSON/gzip payloads & atomic disk writes
static.go                     embedded & pre-compressed static asset server
scrypt.go                     zero-dependency RFC 7914 scrypt (Node.js auth.json compatible)
server_test.go                unit tests and HTTP benchmarks
go.mod                        Go module (zero external dependencies)
public/index.html             bills dashboard UI
public/student-loans.html     student loan tracker UI
public/styles.css             shared styles
public/app.js                 bills client-side logic
public/student-loans.js       student loans client-side logic
public/wallet.svg             app logo & SVG favicon
public/apple-touch-icon.png   180×180 Apple touch icon (generated from wallet.svg)
Dockerfile                    multi-stage Go build -> minimal FROM scratch image
docker-compose.yml            fast Docker Compose setup
```
