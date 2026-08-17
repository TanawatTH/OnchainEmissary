# Integrating OnchainEmissary

Emissary's API is permissionless: no account, no API key, no signup. Any page
or script that can make an HTTP request can turn a contract event into a
Telegram, Discord, email or X notification. This directory is the working
proof — two complete integrations you can run and copy.

| File | What it shows |
|------|---------------|
| [`subscribe-from-template.mjs`](./subscribe-from-template.mjs) | Server-side / CLI integration. Lists templates, subscribes, reads back delivery history. Zero dependencies. |
| [`embed/alerts-widget.html`](./embed/alerts-widget.html) | Frontend integration. A "get alerts" panel a protocol drops into its own dApp — one container div, one script, no build step. |

## Quickstart

Run an instance (or point at a hosted one):

```bash
cd web && npm install && npm run dev     # http://localhost:3000
```

Then:

```bash
node examples/subscribe-from-template.mjs list
node examples/subscribe-from-template.mjs show aave-v3-pool
node examples/subscribe-from-template.mjs subscribe aave-v3-pool --telegram 123456789
```

For the widget, open `examples/embed/alerts-widget.html` in a browser (the API
allows cross-origin requests, so `file://` works) and edit the two constants at
the top of its `<script>` block.

## The three integration shapes

**1. Template → subscribe.** Two calls, no ABI knowledge required. The
templates carry a curated event set for a known protocol, so you can render a
"watch liquidations" button without ever parsing an ABI:

```js
const { template, recommendedEvents } = (
  await fetch(`${API}/api/templates/aave-v3-pool`).then((r) => r.json())
).data;

await fetch(`${API}/api/subscriptions`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    contract: template.address,
    events: recommendedEvents,
    channels: [{ channel: "telegram", recipient: "123456789" }],
  }),
});
```

**2. Discover → subscribe.** For your own contract, or anything not in the
catalog. `POST /api/discover` resolves proxies, pulls the verified ABI and
returns every subscribable event; feed the ones you want straight into
`POST /api/subscriptions`. This is exactly what the web UI does.

**3. Server-side, on behalf of your users.** Same calls from a backend. Because
subscriptions are addressed by id rather than by account, your service holds the
ids and maps them to your own users however you like.

## API reference

Every route returns the same envelope. Check `ok` first — some endpoints
deliberately return HTTP 200 with partial failures inside.

```jsonc
{ "ok": true,  "data": { /* ... */ } }
{ "ok": false, "error": "human-readable reason" }
```

### `GET /api/templates`

Curated event sets for well-known Arbitrum contracts. Static data, no chain
access, cacheable. Optional `?category=lending|dex|perps|governance|token|bridge`.

```jsonc
{
  "total": 10,
  "categories": { "lending": "Lending", "dex": "DEX", "...": "..." },
  "templates": [
    {
      "id": "aave-v3-pool",
      "protocol": "Aave v3",
      "title": "Lending, borrowing & liquidations",
      "category": "lending",
      "address": "0x794a61358D6845594F94dc1DB02A252b5b4814aD",
      "summary": "The Aave v3 Pool — every supply, borrow, ...",
      "recommendedCount": 5,
      "events": [
        {
          "name": "LiquidationCall",
          "signature": "LiquidationCall(address,address,address,uint256,uint256,address,bool)",
          "topic0": "0xe413a321e8681d831f4dbccbca790d2952b56f977908e45be37335533e005286",
          "why": "A borrower's collateral was seized. ...",
          "recommended": true,
          "perDay": 3,
          "band": "quiet",
          "highVolume": false
        }
      ],
      "preselectedPerDay": 4610,
      "preselectedHighVolume": true
    }
  ]
}
```

`recommended` marks the events pre-ticked in the UI. `preselectedPerDay` is
their summed rate — what a user actually signs up for by applying the template
— and is the single number worth putting in front of them before they confirm.

`perDay` is how often the event fired on Arbitrum One during a contiguous
24-hour scan; `volumeMeasuredAt` at the top level dates it, and it is never
more than 90 days old. `band` is `quiet` (≤500/day), `moderate`, or `busy`
(≥2,000/day), and `highVolume` is just `band === "busy"`. The gap between the
bands is deliberate: rates move day to day, and a single cutoff would flip
events across it for no real reason. Show `perDay` itself — the number is the
honest signal, the band is a summary of it.

A `perDay` of 0 means the event did not fire that day, not that it never fires.
`LiquidationCall` is often 0 and is still the best alert Aave has, which is why
volume and recommendation are separate fields. Re-measure, and check that the
pre-selected events fire at all, with:

```bash
node scripts/measure-template-volume.mjs
node scripts/measure-template-volume.mjs --check-liveness
```

### `GET /api/templates/{id}`

One template, plus `recommendedEvents` already shaped as a
`POST /api/subscriptions` body. 404 if the id is unknown.

### `POST /api/discover`

```jsonc
// request
{ "address": "0x..." }

// data
{
  "address": "0x794a...",            // what you asked for — the emitting address
  "isProxy": true,
  "proxyType": "EIP-1967",
  "implementationAddress": "0xb76c...",
  "resolvedAddress": "0xb76c...",     // whose ABI was parsed
  "totalEvents": 16,
  "events": [{ "name": "Supply", "signature": "...", "topicHash": "0x...", "params": [...] }]
}
```

Subscribe using `address`, never `resolvedAddress` — logs are recorded against
the contract that executes, so a subscription on an implementation address
never fires. Anonymous events come back with `topicHash: null` and cannot be
subscribed to; they emit no topic0 to match on.

Errors are typed by status: `404` not a contract, `422` broken proxy, `502`
ABI not verified on Arbiscan, `503` RPC trouble (retry).

### `POST /api/subscriptions`

```jsonc
{
  "contract": "0x794a61358D6845594F94dc1DB02A252b5b4814aD",
  "events": [{ "topic0": "0x...", "name": "LiquidationCall", "signature": "LiquidationCall(...)" }],
  "channels": [{ "channel": "telegram", "recipient": "123456789" }]
}
```

Creates **one subscription per event**, all sharing the channel list, and
returns them under `data.subscriptions` with HTTP 201. Watching starts at the
current head block — past events are not backfilled.

Limits: 50 events per request, 10 channels per subscription, 512 characters per
recipient, and an instance-wide active-subscription ceiling (503 when full).

| Channel | `recipient` |
|---------|-------------|
| `telegram` | Your numeric chat id. DM the bot once, then read `api.telegram.org/bot<TOKEN>/getUpdates`. |
| `discord` | A full webhook URL. Server Settings → Integrations → Webhooks. |
| `email` | An email address, delivered via the instance's SMTP relay. |
| `x` | Omitted — posts come from the instance's own X account, so passing a recipient is rejected. |

Discord webhook URLs are masked in every read response; the token is never
echoed back.

### `GET /api/subscriptions?ids=a,b,c`

Batch read, each with `recentDeliveries` (last 3). **There is no way to list
subscriptions you didn't keep the id for** — that is what permissionless costs.
Persist ids server-side, or in `localStorage` for a browser integration.

### `DELETE /api/subscriptions/{id}`

Deletes it. 404 if it's already gone. Holding the id is the only authorization,
so treat ids as secrets if that matters to you.

### Status endpoints

- `GET /api/alerts/status` → `data.channels[]`, each `{ channel, configured, reason }`. Call this before rendering a channel picker so you don't offer one the instance can't send on.
- `GET /api/watcher/status` → `data.watcher`, the poller's liveness and last scanned block.
- `GET /api/health` → db, watcher, channel and env readiness, plus an `issues[]` array. This is the probe to point uptime monitoring at.

### Rate limits and CORS

Per IP, per route, per minute — defaults: discover 30, subscribe 10,
alerts/test 5, preflight 60, other writes 20. Over the limit you get HTTP 429
with `retry-after`. Reads are unlimited. Limits are per instance and per
process, so a self-hosted deployment can raise them via the
`EMISSARY_*_RATE_PER_MIN` environment variables.

`/api/*` routes send `access-control-allow-origin: *` and answer preflight, so
browser integrations work from any origin. Credentials are never accepted — the
API has no session state to attach.

The one exception is `POST /api/alerts/test`, which is deliberately same-origin
only. It is the only route that sends a message to a destination the caller
names, and its defence is a per-IP limit; a wildcard origin would let any page
spend its visitors' IPs instead of the caller's own. Server-side callers are
unaffected — CORS constrains browsers, not servers — and no integration needs
it: you subscribe from a widget, you don't send test messages from one.

## Adding a template

Templates live in [`web/lib/templates/catalog.ts`](../web/lib/templates/catalog.ts).
Add an entry with the **emitting** address (the proxy, if there is one) and the
canonical event signatures:

```ts
{
  id: "my-protocol-core",
  protocol: "My Protocol",
  title: "What users care about",
  category: "dex",
  address: "0x...",              // checksummed, emitting address
  summary: "One or two sentences on why this contract is worth watching.",
  events: [
    { signature: "Swap(address,uint256,uint256)", why: "...", recommended: true },
  ],
}
```

Never write `topic0` by hand — it is derived from the signature. Get the exact
signatures from the contract itself rather than from memory:

```bash
npm run catalog -- 0xYourContract     # prints every event + topic0
```

Then measure how chatty those events are. `band` and `highVolume` are derived
from `web/lib/templates/volume.json`, never hand-set, and the catalog test
fails on any event with no measurement:

```bash
node scripts/measure-template-volume.mjs   # rewrites volume.json
```

Then confirm the events you pre-selected actually fire:

```bash
node scripts/measure-template-volume.mjs --check-liveness
```

Anything reported `DEAD` is pre-selected and has not fired in 30 days. Being in
the verified ABI is not evidence that a contract emits it — inherited events
are the usual trap, and three shipped this way before the check existed. If the
event is genuinely rare rather than wrong, say so in the catalog:

```ts
{
  signature: "Pause()",
  why: "All token transfers were halted issuer-side.",
  recommended: true,
  quietReason:
    "Circle's emergency stop for USDC. It has never fired on Arbitrum, and an alert that has never fired is exactly the point of subscribing to it.",
}
```

Then verify the entry against the live chain:

```bash
cd web
npm test                                    # offline checks
EMISSARY_LIVE_SMOKE=1 npm test tests/templates.test.ts   # re-discovers every
                                            # template and fails on any event
                                            # missing from the verified ABI
```

That live test is also the drift alarm: if a protocol upgrades its
implementation and retires an event, it fails and names the template. It runs
on request rather than on a schedule for now, so it is worth running whenever
you touch a template. The UI degrades safely in the meantime — it selects only
the events the current ABI still declares and reports the rest as drift rather
than creating a subscription that could never fire.
