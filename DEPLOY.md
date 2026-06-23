# Deploying OnchainEmissary

OnchainEmissary is a **stateful, single-process service**: a Next.js app plus an
in-process watcher that polls Arbitrum on an interval and writes to a local
SQLite database. It is deployed as **one container with a persistent volume** —
not as serverless functions, and not horizontally scaled.

> **One replica only.** The watcher has no distributed lock. Running two
> containers would double-scan the chain and race on delivery. Scale up (a
> bigger box), never out.

---

## 1. Prerequisites

- Docker + Docker Compose on a host with a persistent disk.
- An **Arbiscan API key** (free at <https://arbiscan.io/myapikey>) — required for
  ABI discovery.
- Optionally a dedicated Arbitrum RPC URL (Alchemy/Infura/etc). The public
  `arb1.arbitrum.io/rpc` works but is rate-limited.
- Credentials for whichever alert channels you want live (Telegram bot token,
  SMTP, X/Twitter app keys). Channels left unconfigured are reported as
  "not configured" at runtime and simply don't deliver — they never break the
  others.

## 2. Configure

```bash
cp .env.example .env
# edit .env: ARBISCAN_API_KEY, ARB_RPC_URL, and any channel credentials
```

Every variable is documented in `.env.example`. The only required one for the
service to report healthy is `ARBISCAN_API_KEY`.

> Do **not** set `EMISSARY_DB_PATH` in `.env` for the Docker deployment —
> `docker-compose.yml` pins it to `/data/emissary.db` on the mounted volume.

## 3. Run

```bash
docker compose up -d --build
```

This builds the image (compiling the native `better-sqlite3` binding for Linux),
starts one container, and creates the `emissary-data` volume.

**Without the Compose plugin** (e.g. a bare Docker / Colima install), the
equivalent is:

```bash
docker build -t onchain-emissary:latest .
docker run -d --name onchain-emissary --restart unless-stopped \
  -p 3000:3000 \
  --env-file .env \
  -e EMISSARY_DB_PATH=/data/emissary.db \
  -v emissary-data:/data \
  onchain-emissary:latest
```

Check it:

```bash
docker compose ps                 # STATUS should become "healthy"
curl -s localhost:3000/api/health | jq
```

A healthy response is HTTP `200` with `"ok": true`. The watcher starts
automatically on boot (logged as `[watcher] started; polling every 10000ms`).

## 4. Data persistence & backups

All state — subscriptions and delivery history — lives in the `emissary-data`
volume at `/data/emissary.db` (plus WAL/SHM sidecar files). It survives
`docker compose down` / `up` and image rebuilds.

Back it up while the container runs (SQLite WAL mode makes this safe):

```bash
docker compose exec emissary \
  node -e "require('better-sqlite3')('/data/emissary.db').backup('/data/backup.db')"
docker compose cp emissary:/data/backup.db ./emissary-backup-$(date +%F).db
```

`docker compose down -v` deletes the volume and **all subscriptions** — only use
it when you intend to wipe state.

## 5. Updating / redeploying

```bash
git pull
docker compose up -d --build
```

Compose stops the old container (SIGTERM → the watcher clears its interval and
checkpoints the WAL, within `stop_grace_period: 30s`), then starts the new one
against the same volume. The unique delivery index means an event in flight
during the swap is never delivered twice.

## 6. Health & observability

| Endpoint               | Purpose                                                        |
| ---------------------- | -------------------------------------------------------------- |
| `GET /api/health`      | Aggregate health (DB, watcher, channels, env). `503` if unhealthy. Used by the container `HEALTHCHECK`. |
| `GET /api/watcher/status` | Last tick time, tick count, per-tick stats (logs processed, errors). |
| `GET /api/alerts/status`  | Which channels are configured and why others aren't.        |

For the **>90% uptime KPI**, point an external uptime monitor (UptimeRobot,
Better Uptime, a Prometheus blackbox probe, etc.) at `/api/health` and alert on
non-`200`. `restart: unless-stopped` in compose covers process crashes; the
external probe covers the rest.

## 7. Tuning (env vars)

| Variable                       | Default | Effect                                              |
| ------------------------------ | ------- | --------------------------------------------------- |
| `EMISSARY_POLL_INTERVAL_MS`    | 10000   | How often the watcher polls for new logs.           |
| `EMISSARY_CONFIRMATIONS`       | 5       | Reorg buffer — scan only up to `head - N`.          |
| `EMISSARY_DISPATCH_CONCURRENCY`| 10      | Parallel in-flight deliveries per tick.             |
| `EMISSARY_MAX_ACTIVE_SUBS`     | 5000    | Hard cap on active subscriptions (POST returns 503 above it). |
| `EMISSARY_*_RATE_PER_MIN`      | varies  | Per-IP rate limits (single-instance, in-memory).    |

## 8. Host options

The image is host-agnostic. Anywhere that runs a container with a persistent
disk works:

- **VPS (Hetzner / DigitalOcean / EC2):** `git clone`, `docker compose up -d`.
  Put Nginx/Caddy in front for TLS.
- **Fly.io:** one Machine + a Fly Volume mounted at `/data`; set
  `min_machines_running = 1` so the single watcher stays up.
- **Railway / Render:** deploy from the Dockerfile and attach a persistent disk
  mounted at `/data`. Set the health check path to `/api/health`.

In every case: **a single instance** and a **persistent volume mounted at
`/data`**. Set secrets via the platform's env/secret store rather than a
committed `.env`.

## 9. Why not Vercel / serverless?

The watcher is a long-lived `setInterval` loop and the store is an on-disk SQLite
file. Serverless functions are ephemeral and short-lived, so they would lose the
DB on every cold start and can't host a persistent poller. Running on Vercel
would require re-architecting the watcher into a cron-triggered function and
swapping SQLite for a hosted database — out of scope for this milestone.
