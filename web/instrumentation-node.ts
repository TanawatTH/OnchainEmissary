import { startWatcher } from "./lib/watcher";
import { getChannelStatuses } from "./lib/alerts/dispatcher";

function logBootConfig() {
  const lines: string[] = ["[config] OnchainEmissary boot summary"];

  // RPC
  if (!process.env.ARB_RPC_URL) {
    lines.push(
      "  [WARN] ARB_RPC_URL not set — falling back to public arb1.arbitrum.io/rpc (rate-limited)"
    );
  } else {
    lines.push(`  RPC: ${process.env.ARB_RPC_URL}`);
  }

  // Arbiscan
  if (!process.env.ARBISCAN_API_KEY) {
    lines.push(
      "  [WARN] ARBISCAN_API_KEY not set — /api/discover and POST /api/subscriptions will fail to fetch ABIs"
    );
  } else {
    lines.push("  Arbiscan API key: configured");
  }

  // Channels — surface the configured set so operators don't wait until first
  // dispatch to discover a typo.
  const channels = getChannelStatuses();
  const ready = channels.filter((c) => c.configured).map((c) => c.channel);
  const missing = channels.filter((c) => !c.configured).map((c) => c.channel);
  lines.push(
    `  channels ready: ${ready.length > 0 ? ready.join(", ") : "(none)"}`
  );
  if (missing.length > 0) {
    lines.push(
      `  channels missing config: ${missing.join(", ")} — see /api/alerts/status for reasons`
    );
  }

  // Watcher tuning
  lines.push(
    `  watcher: interval=${process.env.EMISSARY_POLL_INTERVAL_MS ?? "10000"}ms, confirmations=${process.env.EMISSARY_CONFIRMATIONS ?? "5"}`
  );

  console.log(lines.join("\n"));
}

logBootConfig();
startWatcher();
