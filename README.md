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
