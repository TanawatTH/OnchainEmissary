import { describe, it, expect } from "vitest";
import { POST as discover } from "@/app/api/discover/route";

// Opt-in live integration check against real Arbitrum + Arbiscan. Skipped in
// CI and normal runs; enable with:
//
//   EMISSARY_LIVE_SMOKE=1 npm test
//
// Requires ARBISCAN_API_KEY and (ideally) ARB_RPC_URL in the environment / .env.
const LIVE = process.env.EMISSARY_LIVE_SMOKE === "1";

// USDC (native) on Arbitrum One — a verified contract that emits Transfer.
const USDC = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";

describe.skipIf(!LIVE)("live discovery smoke (real Arbiscan + RPC)", () => {
  it(
    "discovers ERC-20 events for a real verified contract",
    async () => {
      const res = await discover(
        new Request("http://localhost/api/discover", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ address: USDC }),
        })
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.ok).toBe(true);

      const names: string[] = json.data.events.map(
        (e: { name: string }) => e.name
      );
      expect(names).toContain("Transfer");

      const transfer = json.data.events.find(
        (e: { name: string }) => e.name === "Transfer"
      );
      expect(transfer.topicHash).toBe(
        "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
      );
    },
    30_000
  );
});
