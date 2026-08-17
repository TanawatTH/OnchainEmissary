# OnchainEmissary

CLI tool that catalogs smart contract events on Arbitrum One. Give it a contract address and it produces a structured JSON file with every event the contract emits, including signatures, topic hashes, and parameter details.

Handles proxy contracts automatically — detects EIP-1967, EIP-1822, beacon, and legacy OpenZeppelin patterns, resolves to the implementation, and fetches the ABI from there.

## Setup

```bash
npm install
cp .env.example .env
```

Fill in your Arbiscan API key in `.env`:

```
ARBISCAN_API_KEY=your_key_here
ARB_RPC_URL=https://arb1.arbitrum.io/rpc
```

Get a free key at [arbiscan.io/myapikey](https://arbiscan.io/myapikey).

## Usage

```bash
npm run catalog -- <contract_address>
```

Example:

```bash
npm run catalog -- 0x794a61358D6845594F94dc1DB02A252b5b4814aD
```

Output goes to `output/<address>.json`.

## What it does

1. Validates the address and checks it has deployed bytecode (rejects EOAs)
2. Reads well-known storage slots to detect proxy patterns — if found, resolves to the implementation address
3. Fetches the verified ABI from Arbiscan (via Etherscan V2 API)
4. Parses every event definition out of the ABI, computes the topic0 hash for each
5. Prints a summary to the console and saves a JSON catalog

## Proxy detection

Checks these storage slots in order:

| Pattern | Slot |
|---------|------|
| EIP-1967 | `0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc` |
| EIP-1967 Beacon | `0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50` |
| EIP-1822 (UUPS) | `0xc5f16f0fcc639fa48a6947836d9850f504798523bf8c9a3a87d5876cf622bcf7` |
| OpenZeppelin legacy | `0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3` |

EIP-1967 is checked first since it covers the majority of proxies on Arbitrum.

## Output format

```json
{
  "address": "0x794a61358D6845594F94dc1DB02A252b5b4814aD",
  "isProxy": true,
  "implementationAddress": "0xb76c1a8da369FC39AAdCF39D2446828BcDF6Ee56",
  "resolvedAddress": "0xb76c1a8da369FC39AAdCF39D2446828BcDF6Ee56",
  "totalEvents": 16,
  "events": [
    {
      "name": "Supply",
      "signature": "Supply(address,address,address,uint256,uint16)",
      "topicHash": "0x2b627736bca15cd5381dcf80b0bf11fd197d01a037c52b927a881a10fb73ba61",
      "params": [
        { "name": "reserve", "type": "address", "indexed": true },
        { "name": "user", "type": "address", "indexed": false },
        { "name": "onBehalfOf", "type": "address", "indexed": true },
        { "name": "amount", "type": "uint256", "indexed": false },
        { "name": "referralCode", "type": "uint16", "indexed": true }
      ]
    }
  ]
}
```

## Project structure

```
src/
  index.ts              entry point, CLI flow
  config.ts             env vars, Arbiscan API config
  provider.ts           viem public client for Arbitrum One
  types.ts              shared interfaces
  contract/
    detector.ts         checks if address has bytecode
    proxy.ts            proxy pattern detection + resolution
    abi.ts              fetches verified ABI from Arbiscan
  events/
    parser.ts           extracts events from ABI, computes topic hashes
    catalog.ts          writes JSON output

web/
  app/                  Next.js routes — discovery UI + JSON API
  lib/
    templates/          curated per-protocol alert templates
    watcher/            block poller, log matching
    alerts/             channel senders + dispatcher
    db/                 SQLite subscriptions & delivery history

examples/               integration toolkit (Node client, embeddable widget)
```

## Dependencies

- **viem** — Arbitrum RPC calls, address checksumming, event hashing
- **chalk** — terminal colors
- **dotenv** — env loading

## Web app & alerts service

The CLI above is the M1 cataloger. The full product — discovery UI, permissionless
subscriptions, the onchain watcher, and multi-channel delivery (Telegram, Discord,
email, X) — lives in [`web/`](web/) as a Next.js app that reuses this `src/` logic
via the `@m1/*` path alias.

```bash
cd web
npm install
npm run dev          # http://localhost:3000
```

The watcher starts automatically with the server (Next.js instrumentation) and
polls Arbitrum for logs matching active subscriptions.

## Protocol templates

Pasting an address and reading an ABI is still work. Templates skip it: each one
pins a well-known Arbitrum contract to the handful of events actually worth
watching, with a line explaining what each one means and how often it really
fires.

```
Aave v3            liquidations, borrows, repayments, supply/withdraw
Arbitrum DAO       proposals created, voted on, extended, queued
Uniswap v3         new pool listings · LP position activity
Balancer v2        vault swaps, joins/exits, new pools
GMX v1             perp opens, closes, liquidations (quiet — v1 traffic moved to v2)
Circle USDC        mints, burns, blacklisting, pause switch
ARB token          delegation and voting power
Arbitrum Bridge    withdrawals routed to their gateway
Curve              twocrypto pool deployments
```

Applying one in the UI runs the same discovery as pasting the address — it just
pre-selects the right events. Nothing is hardcoded past that point: templates
produce the exact same subscriptions a hand-picked selection would.

`topic0` is never written by hand. It's derived from the canonical signature, so
a typo can't quietly become a subscription that never fires, and the drift test
re-checks every template against the live verified ABI:

```bash
cd web
EMISSARY_LIVE_SMOKE=1 npm test tests/templates.test.ts
```

If a protocol upgrades its implementation and retires an event, that test fails
and names the template. Run it before shipping a template change — scheduling
it is still to come, so for now the alarm rings only when someone types the
command. The UI degrades safely in the meantime — it selects only the events
the current ABI still declares and reports the rest as drift.

How chatty each event is is measured rather than guessed:
[`scripts/measure-template-volume.mjs`](scripts/measure-template-volume.mjs)
scans every block of the last 24 hours and writes the per-event daily rate to
`volume.json`, which is what the "≈3,600/day" badges in the UI report. A
template whose pre-selected events add up to a busy feed says so on its card,
before you apply it. Rates expire: a test fails once the snapshot passes 90
days old, so re-running the script is not optional for long.

A rate of 0 is ambiguous — Aave's `LiquidationCall` and an event no contract
has ever emitted look identical. So there is a second check:

```bash
node scripts/measure-template-volume.mjs --check-liveness
```

It asks whether each pre-selected event has fired at all in 30 days. Events
that are rare by design carry a written `quietReason` in the catalog, so every
exception is a claim someone made on purpose rather than a zero nobody read.
It found three pre-selected events that no contract on Arbitrum emits — a
`TxToL1` on the bridge router that withdrawals never touch, a Curve gauge event
deployed by a different factory, and a `ProposalExecuted` that belongs to the
timelock rather than the Governor — all present in their verified ABIs, all
silent for the full 540 days of history scanned.

```
GET /api/templates            whole catalog (static, cacheable)
GET /api/templates/{id}       one template + a ready-to-post event list
```

## Integrating

[`examples/`](examples/) is the integration toolkit: a dependency-free Node
client and a drop-in browser widget, plus a full API reference in
[`examples/README.md`](examples/README.md).

```bash
node examples/subscribe-from-template.mjs list
node examples/subscribe-from-template.mjs subscribe aave-v3-pool --telegram 123456789
```

A protocol can offer alerts from its own dApp with one container div and one
script — see [`examples/embed/alerts-widget.html`](examples/embed/alerts-widget.html).
`/api/*` routes send permissive CORS headers and answer preflight, so browser
integrations work from any origin — with one deliberate exception,
`POST /api/alerts/test`, which stays same-origin because it is the only route
that sends a message to a destination the caller names. There are no accounts and no keys:
a subscription id is its own handle, which means integrators must persist the
ids they create.

## Tests

End-to-end integration tests cover the full flow — detection → subscribe →
watcher tick → dispatch → recorded delivery — with the chain and channels mocked,
so they run anywhere with no secrets:

```bash
cd web
npm test                         # integration suite (mocked)
EMISSARY_LIVE_SMOKE=1 npm test   # also hits real Arbiscan/RPC for discovery
```

## Production deployment

The service runs as a single container with a persistent volume for the SQLite
database:

```bash
cp .env.example .env             # fill in ARBISCAN_API_KEY + channel creds
docker compose up -d --build
```

See [`DEPLOY.md`](DEPLOY.md) for hosts, persistence/backups, health probes, and
the single-instance constraint.
